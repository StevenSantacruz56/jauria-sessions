//! Disposable profiles and real ledger transitions. No native provider or GUI.
#![allow(dead_code)]
#[path="../src/storage.rs"] mod storage;
#[path="../src/codex_store.rs"] mod codex_store;
#[path="../src/legacy_tasks.rs"] mod legacy_tasks;
#[path="../src/process_custody.rs"] mod process_custody;
#[path="../src/orchestration_store.rs"] mod orchestration_store;
#[path="../src/orchestration.rs"] mod orchestration;
#[path="../src/native_sessions.rs"] mod native_sessions;
#[path="../src/rpc_contract.rs"] mod rpc_contract;

use anyhow::Result;
use serde_json::{Value,json};
use std::{path::Path,fs,sync::{Arc,Mutex},thread};
use storage::Store;
use orchestration_store as launches;
use orchestration::{Authority,Decision,Directory};

fn session(id:&str,root:&Path) -> Value{
    json!({"id":id,"title":"Test","kind":"codex","cwd":root,"status":"running","rows":24,"cols":80})
}
fn fixture() -> Result<(tempfile::TempDir,Store,Authority)> {
    let tmp=tempfile::tempdir()?;
    let root=tmp.path().canonicalize()?;
    let mut db=Store::open(&root.join("runner.sqlite"))?;
    db.insert_codex(&session("parent",&root))?;
    let (decision,_)=Decision::prepare(&db.0,&root,"parent",1,2)?;
    let confirmed=decision.confirm(&|_|Ok((true,std::time::Duration::ZERO)))?;
    confirmed.record(&db.0,&root,2)?;
    let mut authority=Authority::default();
    authority.publish(confirmed,"runner:1");
    Ok((tmp,db,authority))
}

fn reserve(db:&mut Store,root:&Path,child:&str) -> Result<()> {
    db.insert_reserved(&session(child,root),true,false,|tx|{
            tx.execute("INSERT INTO orchestration_links VALUES(?,'parent','parent','codex',?,1)",[Some(child),root.to_str()])?;
            tx.execute("INSERT INTO orchestration_launches VALUES(?1,'parent','key',?2,?1,1,'cmd','turn','attempt','reserved',1,1,'/',0,0,0,0)",[child,&"0".repeat(64)])?;
            Ok(())
        })?;
    Ok(())
}

#[test]
fn launch_crash_boundaries_and_lost_response() -> Result<()> {
    for (phase,expected) in [(0,"failed"),(1,"failed"),(2,"unknown"),(3,"submitted"),(4,"submitted"),(5,"failed")] {
        let (tmp,mut db,_)=fixture()?;
        reserve(&mut db,tmp.path(),"child")?;
        if phase>=1 {db.0.execute_batch("UPDATE orchestration_launches SET state='starting'")?;}
        let command=json!({"sessionId":"child","commandId":"cmd","turnId":"turn","attemptId":"attempt","generation":1,"prompt":"synthetic-initial"});
        if phase>=2 {
            let claim=codex_store::start_initial(&db.0,&command)?;
            assert_eq!(claim["shouldSend"],true);
            assert_eq!(codex_store::get_turn(&db.0,"turn")?["prompt"],codex_store::prompt_digest("synthetic-initial"));
            if phase==3 || phase==4 {
                let mut id=claim["result"].clone();
                id["nativeTurnId"]=json!("native");
                codex_store::bind_turn(&db.0,&id)?;
            }
            if phase==4 || phase==5 {
                let result=if phase==4{json!({"nativeTurnId":"native"})}else{json!({"error":"native_start_rejected"})};
                codex_store::finish_command(&db.0,&json!({"commandId":"cmd","result":result}))?;
            }
        }
        drop(db);
        for _ in 0..2{
            let db=Store::open(&tmp.path().join("runner.sqlite"))?;
            let receipt=launches::receipt(&db.0,"parent","key",None)?.unwrap();
            assert_eq!(receipt["state"],expected,"phase {phase}");
            assert_eq!(launches::receipt(&db.0,"parent","key",Some(&"0".repeat(64)))?,Some(receipt));
            assert!(launches::receipt(&db.0,"parent","key",Some("changed")).is_err());
            assert!(launches::receipt(&db.0,"other","key",None)?.is_none());
            if phase>=2{assert_eq!(codex_store::start_initial(&db.0,&command)?["shouldSend"],false);}
        }
    }
    Ok(())
}

#[test]
fn launch_concurrent_reservation_quota_depth_and_revocation() -> Result<()> {
    let (tmp,mut db,mut authority)=fixture()?;
    let root=tmp.path().canonicalize()?;
    db.insert(&session("other",&root))?;
    let grant=authority.current("parent","runner:1")?;
    assert!(grant.directory(&db.0,&root,Path::new("."),2).is_err());
    db.state("other","stopped",json!({}))?;
    let gate=Arc::new(Mutex::new(db));
    let tasks=(0..8).map(|n|{
            let gate=gate.clone();let root=root.clone();
            thread::spawn(move||reserve(&mut gate.lock().unwrap(),&root,&format!("child-{n}")).is_ok())
        }).collect::<Vec<_>>();
    assert_eq!(tasks.into_iter().map(|t|t.join().unwrap() as usize).sum::<usize>(),1);
    let db=gate.lock().unwrap();
    let receipt=launches::receipt(&db.0,"parent","key",None)?.unwrap();
    let child=receipt["sessionId"].as_str().unwrap();
    assert!(Decision::prepare(&db.0,&root,child,1,8).is_err());
    assert!(grant.directory(&db.0,&root,Path::new("."),8).is_err());
    assert!(authority.current("parent","runner:2").is_err());
    assert!(authority.revoke("parent"));
    assert!(authority.current("parent","runner:1").is_err());
    assert!(Authority::default().current("parent","runner:1").is_err());
    assert_eq!(db.sessions()?.len(),3);
    Ok(())
}

#[test]
fn launch_pinned_descriptor_survives_symlink_swap() -> Result<()> {
    let tmp=tempfile::tempdir()?;
    let root=tmp.path().canonicalize()?;
    fs::create_dir(root.join("sub"))?;
    fs::write(root.join("sub/marker"),b"")?;
    let dir=Directory::open(&root,Path::new("sub"))?;
    fs::rename(root.join("sub"),root.join("kept"))?;
    std::os::unix::fs::symlink("/",root.join("sub"))?;
    let mut cmd=std::process::Command::new("/bin/test");
    cmd.args(["-f","marker"]).env_clear();
    dir.pin(&mut cmd)?;
    assert!(cmd.status()?.success());
    assert!(Directory::open(&root,Path::new("sub")).is_err());
    Ok(())
}

#[test]
fn launch_migration_validates_and_rolls_back() -> Result<()> {
    let (tmp,db,_)=fixture()?;
    let path=tmp.path().join("runner.sqlite");
    db.0.execute_batch("DROP TABLE orchestration_reviews; DROP TABLE orchestration_events; DROP TABLE orchestration_results; DROP TABLE orchestration_messages; DROP TABLE orchestration_launches; CREATE TABLE orchestration_launches(bad); PRAGMA user_version=6")?;
    drop(db);
    assert!(Store::open(&path).is_err());
    let db=rusqlite::Connection::open(&path)?;
    assert_eq!(db.query_row("PRAGMA user_version",[],|r|r.get::<_,i64>(0))?,6);
    db.execute_batch("DROP TABLE orchestration_launches")?;
    drop(db);
    let db=Store::open(&path)?;
    assert_eq!(db.retention()?["schemaVersion"],9);
    assert_eq!(launches::history(&db.0)?.len(),1);
    let mut backups=0;
    for entry in fs::read_dir(tmp.path())?.flatten().filter(|e|e.file_name().to_string_lossy().starts_with(".storage-backup-")) {
        let snapshot=rusqlite::Connection::open(entry.path().join("before-migration.sqlite"))?;
        assert_eq!(snapshot.query_row("PRAGMA user_version",[],|r|r.get::<_,i64>(0))?,6);
        backups+=1;
    }
    assert_eq!(backups,2);
    db.0.execute_batch("ALTER TABLE orchestration_launches ADD COLUMN extra")?;
    drop(db);
    assert!(Store::open(&path).is_err());
    Ok(())
}

#[test]
fn launch_contract_bytes_chars_and_closed_channels() {
    let op="orchestration_launch";
    let args=json!({"provider":"codex","title":"😀".repeat(120),"cwd":".","prompt":"é".repeat(8192),"idempotencyKey":"é".repeat(64)});
    assert!(rpc_contract::restricted_args(op,&args).is_ok());
    assert!(rpc_contract::allowed_args(op).is_none());
    for key in ["title","prompt","idempotencyKey","provider","parentId","nativeConfirmed"]{
        let mut bad=args.clone();bad[key]=json!(format!("{}x",args[key].as_str().unwrap_or_default()));
        assert!(rpc_contract::restricted_args(op,&bad).is_err());
    }
    for op in ["input","codex_permission","start_codex","orchestration_set"]{
        assert!(rpc_contract::restricted_args(op,&json!({})).is_err());
    }
}

#[test]
fn launch_stdio_discovery_never_grants_access() -> Result<()> {
    use std::{io::Write,process::{Command,Stdio}};
    let home=tempfile::tempdir()?;
    let mut mcp=Command::new(env!("CARGO_BIN_EXE_aw-runner"))
        .arg("--orchestration-mcp").env_clear().env("HOME",home.path()).current_dir(home.path())
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
    let mut input=mcp.stdin.take().unwrap();
    for (id,method) in ["initialize","tools/list","tools/call","input"].iter().enumerate(){
        writeln!(input,"{}",json!({"jsonrpc":"2.0","id":id,"method":method,"params":{"name":"jauria_list_children","arguments":{}}}))?;
    }
    drop(input);
    let out=mcp.wait_with_output()?;
    assert!(out.status.success());
    let stdout=std::str::from_utf8(&out.stdout)?;
    assert!(stdout.ends_with('\n'));
    let mut replies=stdout.lines().map(serde_json::from_str::<Value>).collect::<serde_json::Result<Vec<_>>>()?;
    replies.sort_by_key(|reply|reply["id"].as_u64());
    assert_eq!(replies.len(),4);
    assert_eq!(replies[0]["result"]["serverInfo"]["name"],"jauria-sesiones");
    assert_eq!(replies[1]["result"]["tools"].as_array().unwrap().len(),6);
    assert_eq!(replies[2]["result"]["isError"],true);
    assert_eq!(replies[3]["error"]["code"],-32601);
    Ok(())
}

#[test]
fn messaging_stdio_results_and_ping_overtake_wait()->Result<()>{
    use std::{io::{BufRead,BufReader,Write},os::unix::{fs::PermissionsExt,net::UnixListener},
        process::{Command,Stdio},time::{Instant,Duration}};
    let home=tempfile::tempdir_in("/tmp")?;
    let socket=home.path().join("sock");
    let listener=UnixListener::bind(&socket)?;
    listener.set_nonblocking(true)?;
    let handle=home.path().join("handle");
    fs::write(&handle,json!({"socket":socket,"child":false}).to_string())?;
    fs::set_permissions(&handle,fs::Permissions::from_mode(0o600))?;
    let mut mcp=Command::new(env!("CARGO_BIN_EXE_aw-runner"))
        .arg("--orchestration-mcp").env_clear().env("JAURIA_SESIONES_HANDLE",&handle)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn()?;
    let mut input=mcp.stdin.take().unwrap();
    let (tx,rx)=std::sync::mpsc::channel();
    let output=mcp.stdout.take().unwrap();
    let reader=thread::spawn(move||{
        let mut stdout=BufReader::new(output);
        let mut line=String::new();
        while stdout.read_line(&mut line).unwrap()!=0 {
            assert!(line.ends_with('\n'));
            let reply:Value=serde_json::from_str(&line).unwrap();
            line.clear();
            if tx.send(reply).is_err(){break}
        }
    });
    let timeout=Duration::from_secs(3);
    let accept=|op:&str|->Result<_>{
        let deadline=Instant::now()+timeout;
        loop {
            match listener.accept(){
                Ok((stream,_))=>{
                    stream.set_read_timeout(Some(timeout))?;
                    let mut line=String::new();
                    BufReader::new(&stream).read_line(&mut line)?;
                    let request:Value=serde_json::from_str(&line)?;
                    assert_eq!(request["op"],op);
                    if op=="orchestration_wait"{assert_eq!(request["args"]["timeoutMs"],30000);}
                    return Ok(stream)
                }
                Err(e) if e.kind()==std::io::ErrorKind::WouldBlock && Instant::now()<deadline=>thread::sleep(Duration::from_millis(5)),
                Err(e)=>return Err(e.into()),
            }
        }
    };
    let call=|id,name:&str,arguments:Value|json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":arguments}});
    writeln!(input,"{}",call(1,"jauria_wait_turn",json!({"sessionId":"a","afterEvent":0,"timeoutMs":30000})))?;
    let mut wait=accept("orchestration_wait")?;
    writeln!(input,"{}",call(2,"jauria_read_result",json!({"sessionId":"b","after":0,"maxBytes":8192})))?;
    let mut results=accept("orchestration_results")?;
    writeln!(results,"{}",json!({"items":[]}))?;
    let reply=rx.recv_timeout(timeout)?;
    assert_eq!(reply["id"],2);
    assert_eq!(reply["result"]["structuredContent"]["items"],json!([]));
    writeln!(input,"{}",json!({"jsonrpc":"2.0","id":3,"method":"ping"}))?;
    assert_eq!(rx.recv_timeout(timeout)?["id"],3);
    writeln!(input,"{}",call(4,"jauria_read_result",json!({"sessionId":"b","after":0,"maxBytes":8192})))?;
    let mut concurrent=accept("orchestration_results")?;
    let finish=std::sync::Barrier::new(2);
    thread::scope(|scope|->Result<()>{
        let other=scope.spawn(||{
            finish.wait();
            writeln!(concurrent,"{}",json!({"items":["concurrent"]}))
        });
        finish.wait();
        writeln!(wait,"{}",json!({"state":"timed_out"}))?;
        other.join().unwrap()?;
        Ok(())
    })?;
    let mut replies=[rx.recv_timeout(timeout)?,rx.recv_timeout(timeout)?];
    replies.sort_by_key(|r|r["id"].as_u64());
    assert_eq!(replies[0]["id"],1);
    assert_eq!(replies[0]["result"]["structuredContent"]["state"],"timed_out");
    assert_eq!(replies[1]["id"],4);
    assert_eq!(replies[1]["result"]["structuredContent"]["items"],json!(["concurrent"]));
    drop(input);
    assert!(mcp.wait()?.success());
    reader.join().unwrap();
    assert!(rx.try_recv().is_err());
    Ok(())
}
