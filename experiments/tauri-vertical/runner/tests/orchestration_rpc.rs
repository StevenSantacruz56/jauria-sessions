//! Real authenticated socket, disposable HOME. No provider, GUI or real profile.
#![allow(dead_code)]
#[path="../src/orchestration_store.rs"] mod orchestration_store;
#[path="../src/native_sessions.rs"] mod native_sessions;
#[path="../src/orchestration.rs"] mod orchestration;
use anyhow::Result;
use rusqlite::Connection;
use serde_json::{Value,json};
use std::{fs, io::{BufRead,BufReader,Write}, os::unix::{fs::{PermissionsExt,symlink},net::UnixStream},
    path::{Path,PathBuf}, process::{Child,Command,Stdio}, thread, time::{Duration,Instant}};

struct Instance { root: tempfile::TempDir, child: Option<Child>, binary: PathBuf }

impl Instance {
    fn new() -> Self { Self::with_binary(PathBuf::from(env!("CARGO_BIN_EXE_aw-runner"))) }
    fn with_binary(binary: PathBuf) -> Self {
        assert!(binary.is_absolute());
        let root = tempfile::Builder::new().prefix("awaa-").tempdir_in("/tmp").unwrap();
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o700)).unwrap();
        fs::create_dir(root.path().join("home")).unwrap();
        let mut instance = Self { root, child: None, binary };
        instance.launch();
        instance
    }
    fn path(&self, name: &str) -> PathBuf { self.root.path().join(name) }
    fn launch(&mut self) {
        let mut cmd = Command::new(&self.binary);
        cmd.arg("--data-dir").arg(self.path("data")).arg("--socket").arg(self.path("sock")).arg("--token-file").arg(self.path("token"));
        // Own HOME: nothing of the account's configuration is read.
        cmd.env("HOME", self.path("home")).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::inherit());
        self.child = Some(cmd.spawn().unwrap());
        let end = Instant::now() + Duration::from_secs(5);
        loop {
            if self.path("token").exists() && self.try_rpc("status", json!({})).is_some() { break; }
            assert!(Instant::now() < end, "runner did not become ready");
            assert!(self.child.as_mut().unwrap().try_wait().unwrap().is_none(), "runner exited at startup");
            thread::sleep(Duration::from_millis(10));
        }
    }
    fn raw(&self, request: Value) -> std::io::Result<(Value, usize)> {
        let mut stream = UnixStream::connect(self.path("sock"))?;
        stream.set_read_timeout(Some(Duration::from_secs(10)))?;
        stream.set_write_timeout(Some(Duration::from_secs(5)))?;
        serde_json::to_writer(&mut stream, &request)?;
        stream.write_all(b"\n")?;
        let mut line = String::new();
        BufReader::new(stream).read_line(&mut line)?;
        Ok((serde_json::from_str(&line)?, line.len()))
    }
    fn try_raw(&self, op: &str, args: Value) -> Option<(Value, usize)> {
        let token = fs::read_to_string(self.path("token")).ok()?;
        self.raw(json!({"version":1,"token":token,"op":op,"args":args})).ok()
    }
    fn try_rpc(&self, op: &str, args: Value) -> Option<Value> { self.try_raw(op, args).map(|(v, _)| v) }
    fn rpc(&self, op: &str, args: Value) -> Value {
        let response = self.try_rpc(op, args).unwrap_or_else(|| panic!("RPC {op}: transport failure"));
        assert_eq!(response["ok"], true, "RPC {op}: {}", response["error"]);
        response["result"].clone()
    }
    fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = self.try_rpc("shutdown", json!({}));
            let end = Instant::now() + Duration::from_secs(10);
            while child.try_wait().unwrap().is_none() && Instant::now() < end { thread::sleep(Duration::from_millis(10)); }
            if child.try_wait().unwrap().is_none() { let _ = child.kill(); }
            let _ = child.wait();
        }
    }
}
impl Drop for Instance { fn drop(&mut self) { self.stop(); } }

fn seed(app:&Instance)->Result<Connection>{
    let db=Connection::open(app.path("data/runner.sqlite"))?;
    let cwd=app.path("home").canonicalize()?;
    for id in ["parent","child","other"] {
        db.execute("INSERT INTO sessions(id,title,kind,status,rows,cols,cwd) VALUES(?1,?1,'codex','exited',24,80,?2)",rusqlite::params![id,cwd.to_str()])?;
    }
    Ok(db)
}
fn set(id:&str,status:&Value,enabled:bool,max:usize)->Value{
    json!({"id":id,"generation":status["generation"],"enabled":enabled,"maxChildren":max})
}
fn rejected(app:&Instance,args:Value){
    assert_eq!(app.try_rpc("orchestration_set",args).unwrap()["ok"],false);
}

#[test]
fn v5_backup_no_implicit_grant_and_runner_restart()->Result<()>{
    let mut app=Instance::new();
    app.stop();
    let db=seed(&app)?;
    db.execute_batch("DROP TABLE orchestration_reviews; DROP TABLE orchestration_events; DROP TABLE orchestration_results; DROP TABLE orchestration_messages; DROP TABLE orchestration_launches; DROP TABLE orchestration_links; DROP TABLE orchestration_grants; PRAGMA user_version=5")?;
    drop(db);
    app.launch();
    let status=app.rpc("status",json!({}));
    assert_eq!(status["orchestrationVersion"],1);
    assert_eq!(status["orchestrationRevision"],0);
    assert_eq!(status["retention"]["schemaVersion"],9);
    assert_eq!(status["sessions"].as_array().unwrap().len(),3);
    assert_eq!(app.rpc("orchestration_tree",json!({})),json!({"revision":0,"roots":[],"children":[]}));
    let backup=fs::read_dir(app.path("data"))?.flatten().find(|p|p.file_name().to_string_lossy().starts_with(".storage-backup-")).unwrap();
    let before=Connection::open(backup.path().join("before-migration.sqlite"))?;
    assert_eq!(before.query_row("PRAGMA user_version",[],|r|r.get::<_,i64>(0))?,5);
    assert_eq!(before.query_row("SELECT count(*) FROM sessions",[],|r|r.get::<_,i64>(0))?,3);
    rejected(&app,set("fake",&status,true,1));
    rejected(&app,set("parent",&status,true,0));
    rejected(&app,set("parent",&status,true,8));
    let mut forged=set("parent",&status,true,1);
    forged["nativeConfirmed"]=json!(true);
    rejected(&app,forged);
    app.stop();
    app.launch();
    rejected(&app,set("parent",&status,false,1));
    assert_eq!(app.rpc("orchestration_tree",json!({}))["roots"],json!([]));
    Ok(())
}

#[test]
fn child_never_becomes_a_parent_even_after_purge_revocation_and_restart()->Result<()>{
    let mut app=Instance::new();
    app.stop();
    let db=seed(&app)?;
    let root=app.path("home").canonicalize()?;
    db.execute("UPDATE sessions SET status='running' WHERE id='parent'",[])?;
    assert!(orchestration::Decision::prepare(&db,&root,"parent",2,2).is_err());
    let (decision,_fd)=orchestration::Decision::prepare(&db,&root,"parent",1,2)?;
    decision.confirm(&|_|Ok((true,Duration::ZERO)))?.record(&db,&root,2)?;
    db.execute("INSERT INTO orchestration_links VALUES('child','parent','parent','codex',?,1)",[root.to_str()])?;
    db.execute_batch("UPDATE sessions SET status='running' WHERE id='child'")?;
    let error=orchestration::Decision::prepare(&db,&app.path("data"),"child",1,2).err().unwrap();
    assert_eq!(error.to_string(),"Una hija no puede orquestar");
    for parent in ["child","fake","parent"] { // granddaughter, invented parent, quota full
        assert!(db.execute("INSERT INTO orchestration_links VALUES('other',?1,?1,'codex',?2,2)",[Some(parent),root.to_str()]).is_err());
    }
    db.execute_batch("INSERT INTO events(session_id,kind,data) VALUES('child','output','AQ=='); UPDATE sessions SET status='exited'")?;
    drop(db);
    app.launch();
    let status=app.rpc("status",json!({}));
    let tree=app.rpc("orchestration_tree",json!({}));
    assert_eq!(tree["roots"][0]["enabled"],false);
    assert_eq!(tree["roots"][0]["requiresConfirmation"],true);
    assert_eq!(tree["children"][0]["parentId"],"parent");
    rejected(&app,set("child",&status,true,1));
    let purged=app.rpc("purge_history",json!({"id":"child","confirmed":true}));
    assert_eq!(purged["purgedRanges"],1);
    let revoked=app.rpc("orchestration_set",set("parent",&status,false,1));
    assert!(revoked["revision"].as_u64()>tree["revision"].as_u64());
    assert_eq!(app.rpc("orchestration_set",set("parent",&status,false,1)),revoked);
    app.stop();
    app.launch();
    let new=app.rpc("orchestration_tree",json!({}));
    assert_eq!(new["children"],tree["children"]);
    assert_eq!(new["roots"][0]["enabled"],false);
    rejected(&app,set("child",&app.rpc("status",json!({})),true,1));
    Ok(())
}

#[test]
fn component_boundaries_symlinks_and_replacement_during_confirmation()->Result<()>{
    use orchestration::{Decision,Directory};
    let tmp=tempfile::tempdir()?;
    let root=tmp.path().canonicalize()?.join("home");
    fs::create_dir(&root)?;
    let db=fixture(&root)?;
    let sub=root.join("allowed");
    fs::create_dir(&sub)?;
    symlink(&sub,root.join("alias"))?;
    let sibling=root.with_file_name("home-other");
    fs::create_dir(&sibling)?;
    for bad in [Path::new("allowed/../allowed"),Path::new("alias"),Path::new("../home"),&sibling] {
        assert!(Directory::open(&root,bad).is_err());
    }
    let held=Directory::open(&root,&sub)?;
    let original=held.identity()?;
    fs::rename(&sub,root.join("moved"))?;
    symlink(&sibling,&sub)?;
    assert!(Directory::open(&root,&sub).is_err());
    assert_eq!(held.identity()?,original);
    let (pending,_held)=Decision::prepare(&db,&root,"parent",1,2)?;
    fs::rename(&root,root.with_file_name("old"))?;
    fs::create_dir(&root)?;
    assert!(pending.confirm(&|_|Ok((true,Duration::ZERO)))?.record(&db,&root,2).is_err());
    assert!(orchestration_store::history(&db)?.is_empty());
    assert!(orchestration_store::links(&db)?.is_empty());
    Ok(())
}

fn fixture(root:&Path)->Result<Connection> {
    let db=Connection::open_in_memory()?;
    db.execute_batch("CREATE TABLE sessions(id TEXT PRIMARY KEY,kind TEXT,status TEXT,cwd TEXT);
        CREATE TABLE codex_sessions(session_id TEXT PRIMARY KEY,generation INTEGER);")?;
    db.execute_batch(orchestration_store::SCHEMA)?;
    for id in ["parent","child","other"] {
        db.execute("INSERT INTO sessions VALUES(?,'codex','running',?)",[Some(id),root.to_str()])?;
    }
    Ok(db)
}

#[test]
fn authority_is_scoped_to_the_real_parent_process_epoch_and_quota()->Result<()> {
    use orchestration::{Authority,Decision};
    let tmp=tempfile::tempdir()?;
    let root=tmp.path().canonicalize()?;
    fs::set_permissions(&root,fs::Permissions::from_mode(0o700))?;
    let db=fixture(&root)?;
    let here=Path::new(".");
    let mut authority=Authority::default();
    let confirmed=Decision::prepare(&db,&root,"parent",1,4)?.0.confirm(&|_|Ok((true,Duration::ZERO)))?;
    confirmed.record(&db,&root,4)?;
    assert!(authority.current("parent","r:1").is_err());
    authority.publish(confirmed,"r:1");
    assert!(authority.current("other","r:1").is_err());
    assert!(authority.current("parent","restart:1").is_err());
    assert!(authority.current("parent","r:2").is_err());
    let grant=authority.current("parent","r:1")?;
    assert!(grant.directory(&db,&root,here,3).is_err());
    grant.directory(&db,&root,here,4)?;
    db.execute("INSERT INTO orchestration_links VALUES('child','parent','parent','codex',?,1)",[root.to_str()])?;
    db.execute_batch("UPDATE orchestration_grants SET max_children=7")?;
    assert!(grant.directory(&db,&root,here,8).is_err());
    // A direct link is conclusive even when native profile lookup would fail.
    let alias=root.join("profile-link");
    symlink(&root,&alias)?;
    for (path,max) in [(&root,1),(&alias,1),(&root,4)] {
        let error=Decision::prepare(&db,path,"child",max,4).err().unwrap();
        assert_eq!(error.to_string(),"Una hija no puede orquestar","{path:?}, max={max}");
    }
    assert!(db.execute("INSERT INTO orchestration_links VALUES('other','child','child','codex',?,1)",[root.to_str()]).is_err());
    db.execute_batch("UPDATE sessions SET status='exited' WHERE id='child'")?;
    grant.directory(&db,&root,here,4)?;
    authority.revoke("parent");
    assert!(authority.current("parent","r:1").is_err());
    Ok(())
}
