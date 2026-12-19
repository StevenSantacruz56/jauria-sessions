//! Disposable SQLite and restricted wire fixtures. The in-process runner
//! additionally exercises the actor and revocation in runner_orchestration.
#![allow(dead_code)]
#[path="../src/storage.rs"] mod storage;
#[path="../src/codex_store.rs"] mod codex_store;
#[path="../src/legacy_tasks.rs"] mod legacy_tasks;
#[path="../src/process_custody.rs"] mod process_custody;
#[path="../src/orchestration_store.rs"] mod orchestration_store;
#[path="../src/native_sessions.rs"] mod native_sessions;
#[path="../src/rpc_contract.rs"] mod rpc_contract;

use anyhow::Result;
use rusqlite::Connection;
use serde_json::{json,Value};
use storage::Store;
use orchestration_store::messages as queue;

fn fixture()->Result<(tempfile::TempDir,Store)>{
    let tmp=tempfile::tempdir()?;
    let mut db=Store::open(&tmp.path().join("runner.sqlite"))?;
    for id in ["p","c"]{
        db.insert_codex(&json!({"id":id,"title":id,"cwd":tmp.path(),"kind":"codex","status":"running","rows":24,"cols":80}))?;
        codex_store::bind_thread(&db.0,id,1,id)?;
    }
    orchestration_store::grant(&db.0,"p","/",1,(1,1))?;
    db.0.execute_batch("INSERT INTO orchestration_links VALUES('c','p','p','codex','/',1)")?;
    let mut claim=codex_store::start_initial(&db.0,&json!({"sessionId":"c","generation":1,"commandId":"cmd","turnId":"t","attemptId":"a","prompt":"fixture"}))?["result"].clone();
    claim["nativeTurnId"]=json!("native");
    codex_store::bind_turn(&db.0,&claim)?;
    Ok((tmp,db))
}

fn send(n:usize)->Value{json!({"sessionId":"c","text":format!("msg-{n}"),"idempotencyKey":n.to_string()})}
fn report()->Value{json!({"turnId":"t","status":"partial","result":"abc","idempotencyKey":"r"})}

#[test]
fn messaging_fifo_duplicate_quota_permission_and_restart()->Result<()>{
    let (tmp,db)=fixture()?;
    for n in 0..16{
        let args=send(n);
        let receipt=queue::enqueue(&db.0,"p","c",1,1,&args)?;
        assert_eq!(receipt,queue::enqueue(&db.0,"p","c",1,1,&args)?);
        assert_eq!(receipt["state"],"queued");
    }
    assert!(queue::enqueue(&db.0,"p","c",1,1,&send(16)).is_err());
    let mut conflict=send(0);conflict["text"]=json!("changed");
    assert!(queue::enqueue(&db.0,"p","c",1,1,&conflict).is_err());
    db.0.execute_batch("INSERT INTO provider_requests VALUES('approval','c','t','a',1,'1','command','{}','pending',NULL)")?;
    assert_eq!(queue::notice(&db.0,"c")?.as_deref(),Some("permission_pending"));
    assert!(queue::event(&db.0,"c",0)?.is_none());
    drop(db);
    let db=Store::open(&tmp.path().join("runner.sqlite"))?;
    assert_eq!(db.0.query_row("SELECT count(*) FROM orchestration_messages WHERE state='suspended' AND body IS NULL AND reason='restart'",[],|r|r.get::<_,i64>(0))?,16);
    assert!(queue::event(&db.0,"c",0)?.is_none());
    Ok(())
}

#[test]
fn messaging_absent_results_secret_rejection_and_purge()->Result<()>{
    let (_tmp,mut db)=fixture()?;
    assert_eq!(queue::results(&db.0,"c",0,8192)?["items"],json!([]));
    assert!(queue::report(&db.0,"p",1,&report()).is_err());
    assert!(queue::report(&db.0,"c",2,&report()).is_err());
    for pattern in ["sk-proj-","ghp_","Bearer ","password=","-----BEGIN PRIVATE KEY-----","x-api-key:","AKIA","token="]{
        let mut args=report();
        args["result"]=json!(format!("{pattern}{}", "X".repeat(42)));
        assert!(queue::report(&db.0,"c",1,&args).is_err());
    }
    let accepted=queue::report(&db.0,"c",1,&report())?;
    assert_eq!(accepted,queue::report(&db.0,"c",1,&report())?);
    assert_eq!(queue::results(&db.0,"c",0,2)?["truncated"],true);
    let result=queue::results(&db.0,"c",0,3)?;
    assert_eq!(result["items"][0]["untrusted"],true);
    assert_eq!(result["items"][0]["status"],"partial");
    assert!(queue::event(&db.0,"c",0)?.is_none());
    db.state("c","stopped",json!({}))?;
    db.purge_history(&["c".into()])?;
    assert_eq!(queue::results(&db.0,"c",0,8192)?["items"],json!([]));
    Ok(())
}

#[test]
fn messaging_content_expires_and_receipts_survive()->Result<()>{
    let (_tmp,db)=fixture()?;
    let first=queue::enqueue(&db.0,"p","c",1,1,&send(0))?;
    queue::report(&db.0,"c",1,&report())?;
    db.0.execute_batch("UPDATE orchestration_results SET created=0;UPDATE orchestration_messages SET created=0")?;
    queue::expire(&db.0)?;
    let retry=queue::enqueue(&db.0,"p","c",1,1,&send(0))?;
    assert_eq!(first["messageId"],retry["messageId"]);
    assert_eq!(retry["state"],"expired");
    assert_eq!(db.0.query_row("SELECT count(body) FROM orchestration_results",[],|r|r.get::<_,i64>(0))?,0);
    Ok(())
}

#[test]
fn messaging_v8_keeps_results_pending_until_reviewed()->Result<()>{
    let (tmp,db)=fixture()?;
    queue::report(&db.0,"c",1,&report())?;
    db.0.execute_batch("DROP TABLE orchestration_reviews; PRAGMA user_version=8")?;
    drop(db);
    let db=Store::open(&tmp.path().join("runner.sqlite"))?;
    let mut row=json!({"id":"c"});
    queue::annotate(&db.0,&mut row)?;
    assert_eq!(row["latestResult"],1);
    assert!(row["reviewedResult"].is_null());
    assert!(queue::review(&db.0,"c",1)?);
    assert!(!queue::review(&db.0,"c",1)?);
    Ok(())
}

#[test]
fn messaging_v7_backup_transaction_and_validation()->Result<()>{
    let (tmp,db)=fixture()?;
    let path=tmp.path().join("runner.sqlite");
    db.0.execute_batch("DROP TABLE orchestration_reviews; DROP TABLE orchestration_events; DROP TABLE orchestration_results; DROP TABLE orchestration_messages; CREATE TABLE orchestration_results(bad); PRAGMA user_version=7")?;
    drop(db);
    assert!(Store::open(&path).is_err());
    let db=Connection::open(&path)?;
    assert_eq!(db.query_row("PRAGMA user_version",[],|r|r.get::<_,i64>(0))?,7);
    assert!(db.prepare("SELECT seq FROM orchestration_messages").is_err());
    db.execute_batch("DROP TABLE orchestration_results")?;
    drop(db);
    let db=Store::open(&path)?;
    assert_eq!(db.retention()?["schemaVersion"],9);
    let mut backups=0;
    for entry in std::fs::read_dir(tmp.path())?.flatten().filter(|e|e.file_name().to_string_lossy().starts_with(".storage-backup-")){
        let snapshot=Connection::open(entry.path().join("before-migration.sqlite"))?;
        assert_eq!(snapshot.query_row("PRAGMA user_version",[],|r|r.get::<_,i64>(0))?,7);
        backups+=1;
    }
    assert_eq!(backups,2);
    db.0.execute_batch("DROP INDEX orchestration_fifo")?;
    drop(db);
    assert!(Store::open(&path).is_err());
    Ok(())
}

#[test]
fn messaging_closed_contract_and_utf8_limits(){
    for (op,mut args,field) in [("orchestration_send",send(0),"text"),("orchestration_report",report(),"result")]{
        args[field]=json!("é".repeat(4096));
        assert!(rpc_contract::restricted_args(op,&args).is_ok());
        args[field]=json!("é".repeat(4097));
        assert!(rpc_contract::restricted_args(op,&args).is_err());
        args[field]=json!("ok");args["parentId"]=json!("p");
        assert!(rpc_contract::restricted_args(op,&args).is_err());
    }
    for op in ["input","interrupt","codex_interrupt","codex_permission","session_events","terminal_live","history","transcript"]{
        assert!(rpc_contract::restricted_args(op,&json!({})).is_err());
    }
    for n in [-1,30001]{assert!(rpc_contract::restricted_args("orchestration_wait",&json!({"sessionId":"c","afterEvent":0,"timeoutMs":n})).is_err());}
}

#[test]
fn messaging_three_busy_messages_require_three_distinct_completions()->Result<()>{
    let (_tmp,db)=fixture()?;
    let mut ids=Vec::new();
    for n in 0..3 {
        let receipt=queue::enqueue(&db.0,"p","c",1,1,&send(n))?;
        ids.push(receipt["messageId"].as_str().unwrap().to_owned());
    }
    assert!(queue::reserve(&db.0,"c",&ids[0],"t","early").is_err());
    let mut previous="t".to_owned();
    let mut cursor=0;
    for (n,id) in ids.iter().enumerate(){
        let turn=format!("next-{n}");
        let native=format!("native-{n}");
        queue::completed(&db.0,"c",1,&previous,&native,"completed")?;
        let event=queue::event(&db.0,"c",cursor)?.unwrap();
        assert_eq!(event["turnId"],previous);
        cursor=event["cursor"].as_i64().unwrap();
        if n==0 {
            db.0.execute_batch("INSERT INTO provider_requests VALUES('approval','c','t','a',1,'1','command','{}','pending',NULL)")?;
            assert!(queue::reserve(&db.0,"c",id,&previous,&turn).is_err());
            db.0.execute_batch("UPDATE provider_requests SET status='invalidated'")?;
            assert!(queue::reserve(&db.0,"c",&ids[1],&previous,&turn).is_err());
        }
        queue::reserve(&db.0,"c",id,&previous,&turn)?;
        assert!(queue::completed(&db.0,"c",1,&previous,&native,"completed").is_err());
        assert!(queue::event(&db.0,"c",cursor)?.is_none());
        if n<2 { assert!(queue::reserve(&db.0,"c",&ids[n+1],&previous,"duplicate").is_err()); }
        previous=turn;
    }
    assert_eq!(db.0.query_row("SELECT count(*) FROM orchestration_messages WHERE body IS NULL AND state='uncertain'",[],|r|r.get::<_,i64>(0))?,3);
    Ok(())
}

#[test]
fn messaging_synthetic_sensitive_results_blocked_in_both_directions()->Result<()>{
    let (_tmp,db)=fixture()?;
    for body in [
        "--password dummy","--password=dummy","--token dummy","--token=dummy",
        "--secret dummy","--secret=dummy","https://hooks.slack.com/services/example",
        "-----BEGIN PGP PRIVATE KEY BLOCK-----","-----BEGIN OPENSSH PRIVATE KEY-----",
        "-----BEGIN RSA PRIVATE KEY-----","-----BEGIN PRIVATE KEY-----",
        "ghp_dummy","github_pat_dummy","xoxa-dummy","xoxb-dummy","xoxp-dummy",
        "sk-dummy","AKIAdummy","Authorization: Bearer dummy","https://user:dummy@example.invalid/",
    ] {
        let mut args=report();
        args["result"]=json!(body);
        assert!(queue::report(&db.0,"c",1,&args).is_err());
        db.0.execute("INSERT INTO orchestration_results(id,child,turn,status,body,key_hash,digest) VALUES('test','c','t','partial',?,'test','test')",[body])?;
        assert!(queue::results(&db.0,"c",0,8192).is_err());
        db.0.execute("DELETE FROM orchestration_results",[])?;
    }
    Ok(())
}
