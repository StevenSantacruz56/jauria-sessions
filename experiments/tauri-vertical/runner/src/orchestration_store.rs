//! Untrusted confirmation history and immutable depth-one ancestry. No event bodies.
use anyhow::{Result, ensure};
use rusqlite::{Connection, params};
use serde_json::{Value,json};

pub const SCHEMA: &str = "
CREATE TABLE orchestration_grants(
 session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id),
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 root_cwd TEXT NOT NULL, max_children INTEGER NOT NULL CHECK(max_children BETWEEN 1 AND 7),
 epoch INTEGER NOT NULL CHECK(epoch>0), updated_at INTEGER NOT NULL,
 root_dev INTEGER NOT NULL, root_ino INTEGER NOT NULL);
CREATE TABLE orchestration_links(
 child_id TEXT PRIMARY KEY NOT NULL, parent_id TEXT NOT NULL REFERENCES orchestration_grants(session_id),
 root_id TEXT NOT NULL CHECK(root_id=parent_id AND child_id<>parent_id),
 provider TEXT NOT NULL CHECK(provider IN ('codex','claude')), canonical_cwd TEXT NOT NULL,
 created_at INTEGER NOT NULL);
CREATE INDEX orchestration_parent ON orchestration_links(parent_id);
CREATE TRIGGER orchestration_root_only BEFORE INSERT ON orchestration_grants
 WHEN EXISTS(SELECT 1 FROM orchestration_links WHERE child_id=NEW.session_id)
 BEGIN SELECT RAISE(ABORT,'Una hija no puede orquestar'); END;
CREATE TRIGGER orchestration_depth BEFORE INSERT ON orchestration_links
 WHEN EXISTS(SELECT 1 FROM orchestration_grants WHERE session_id=NEW.child_id)
 OR EXISTS(SELECT 1 FROM orchestration_links WHERE child_id=NEW.parent_id)
 OR NOT EXISTS(SELECT 1 FROM orchestration_grants g WHERE g.session_id=NEW.parent_id AND enabled=1 AND
 (SELECT count(*) FROM orchestration_links l LEFT JOIN sessions s ON s.id=l.child_id
  WHERE l.parent_id=g.session_id AND (s.status IS NULL OR s.status NOT IN ('exited','stopped','failed','interrupted','released'))) < g.max_children)
 BEGIN SELECT RAISE(ABORT,'Parentesco o cuota inválidos'); END;
CREATE TRIGGER orchestration_no_reparent BEFORE UPDATE ON orchestration_links
 BEGIN SELECT RAISE(ABORT,'Parentesco permanente'); END;
CREATE TRIGGER orchestration_no_forget BEFORE DELETE ON orchestration_links
 BEGIN SELECT RAISE(ABORT,'Parentesco permanente'); END;";

pub fn validate_schema(db:&Connection)->Result<()> {
    fn definitions(db:&Connection)->Result<Vec<String>> {
        Ok(db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name IN ('orchestration_grants','orchestration_links') AND sql IS NOT NULL ORDER BY name")?
            .query_map([],|r|r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }
    let reference=Connection::open_in_memory()?;
    reference.execute_batch(SCHEMA)?;
    ensure!(definitions(db)?==definitions(&reference)?, "Unsupported orchestration schema");
    ensure!(!db.query_row("SELECT EXISTS(SELECT 1 FROM orchestration_links l LEFT JOIN orchestration_grants g ON g.session_id=l.parent_id WHERE g.session_id IS NULL OR EXISTS(SELECT 1 FROM orchestration_grants WHERE session_id=l.child_id))",[],|r|r.get::<_,bool>(0))?, "Invalid orchestration ancestry");
    Ok(())
}

pub fn history(db:&Connection)->Result<Vec<Value>>{
    let roots=db.prepare("SELECT session_id,enabled,root_cwd,max_children FROM orchestration_grants ORDER BY session_id")?
        .query_map([],|r|Ok(json!({"id":r.get::<_,String>(0)?,"enabled":false,"requiresConfirmation":r.get::<_,bool>(1)?,"rootCwd":r.get::<_,String>(2)?,"maxChildren":r.get::<_,i64>(3)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(roots)
}
pub fn links(db:&Connection)->Result<Vec<Value>>{
    let children=db.prepare("SELECT child_id,parent_id,root_id,provider,canonical_cwd FROM orchestration_links ORDER BY parent_id,child_id")?
        .query_map([],|r|Ok(json!({"id":r.get::<_,String>(0)?,"parentId":r.get::<_,String>(1)?,"rootId":r.get::<_,String>(2)?,"provider":r.get::<_,String>(3)?,"canonicalCwd":r.get::<_,String>(4)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(children)
}

pub fn revoke(db:&Connection,id:&str)->Result<()> {
    db.execute("UPDATE orchestration_grants SET enabled=0,epoch=epoch+1,updated_at=unixepoch() WHERE session_id=? AND enabled=1",[id])?;
    Ok(())
}

pub fn grant(db:&Connection,id:&str,cwd:&str,max:usize,identity:(i64,i64))->Result<()> {
    db.execute("INSERT INTO orchestration_grants VALUES (?,1,?,?,1,unixepoch(),?,?)
        ON CONFLICT(session_id) DO UPDATE SET enabled=1,epoch=epoch+1,updated_at=unixepoch(),
        max_children=excluded.max_children,root_cwd=excluded.root_cwd,root_dev=excluded.root_dev,root_ino=excluded.root_ino",
        params![id,cwd,max as i64,identity.0,identity.1])?;
    Ok(())
}

pub const LAUNCH_SCHEMA:&str="
CREATE TABLE orchestration_launches(
 operation_id TEXT PRIMARY KEY NOT NULL,
 parent_id TEXT NOT NULL REFERENCES orchestration_grants(session_id),
 idempotency_key TEXT NOT NULL CHECK(length(CAST(idempotency_key AS BLOB)) BETWEEN 1 AND 128),
 payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
 child_id TEXT NOT NULL UNIQUE REFERENCES orchestration_links(child_id),
 generation INTEGER NOT NULL CHECK(generation=1),
 command_id TEXT NOT NULL UNIQUE, turn_id TEXT NOT NULL UNIQUE, attempt_id TEXT NOT NULL UNIQUE,
 state TEXT NOT NULL CHECK(state IN ('reserved','starting','submitted','failed','unknown')),
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 root_cwd TEXT NOT NULL, root_dev INTEGER NOT NULL, root_ino INTEGER NOT NULL,
 cwd_dev INTEGER NOT NULL, cwd_ino INTEGER NOT NULL,
 UNIQUE(parent_id,idempotency_key));";

pub fn validate_launches(db:&Connection)->Result<()> {
    let reference=Connection::open_in_memory()?;
    reference.execute_batch(LAUNCH_SCHEMA)?;
    fn definitions(db:&Connection)->Result<Vec<String>>{
        Ok(db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='orchestration_launches' AND sql IS NOT NULL ORDER BY name")?.query_map([],|r|r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }
    ensure!(definitions(db)?==definitions(&reference)?,"Unsupported launch schema");
    ensure!(!db.query_row("SELECT EXISTS(SELECT 1 FROM orchestration_launches a LEFT JOIN orchestration_links l ON l.child_id=a.child_id AND l.parent_id=a.parent_id AND l.provider='codex' LEFT JOIN sessions s ON s.id=a.child_id AND s.kind='codex' WHERE l.child_id IS NULL OR s.id IS NULL)",[],|r|r.get::<_,bool>(0))?,"Invalid launch ancestry");
    Ok(())
}

// A claim alone cannot distinguish a crash before write from a lost reply.
// Only native evidence can upgrade an uncertain delivery. Never replay.
pub fn reconcile(db:&Connection,child:Option<&str>,ended:bool)->Result<bool> {
    let changed=db.execute("WITH resolved AS (SELECT a.operation_id, CASE
        WHEN EXISTS(SELECT 1 FROM model_turns t JOIN model_attempts m ON m.turn_id=t.id
         WHERE t.id=a.turn_id AND t.session_id=a.child_id AND m.id=a.attempt_id AND m.generation=a.generation AND t.native_turn_id IS NOT NULL) THEN 'submitted'
        WHEN EXISTS(SELECT 1 FROM provider_commands WHERE id=a.command_id AND state='completed' AND
          (json_extract(result,'$.delivery')='not_sent' OR json_extract(result,'$.error')='native_start_rejected')) THEN 'failed'
        WHEN EXISTS(SELECT 1 FROM provider_commands WHERE id=a.command_id) THEN 'unknown'
        WHEN ?2 THEN 'failed' ELSE state END AS next_state FROM orchestration_launches a
        WHERE (?1 IS NULL OR child_id=?1) AND state IN ('reserved','starting','unknown'))
        UPDATE orchestration_launches SET updated_at=unixepoch(),state=resolved.next_state FROM resolved
        WHERE orchestration_launches.operation_id=resolved.operation_id AND state<>resolved.next_state",params![child,ended])?;
    Ok(changed>0)
}

pub fn receipt(db:&Connection,parent:&str,key:&str,digest:Option<&str>)->Result<Option<Value>>{
    use rusqlite::OptionalExtension;
    let row=db.query_row("SELECT operation_id,child_id,state,turn_id,payload_digest FROM orchestration_launches WHERE parent_id=? AND idempotency_key=?",[parent,key],|r|Ok((json!({
        "operationId":r.get::<_,String>(0)?,"sessionId":r.get::<_,String>(1)?,"state":r.get::<_,String>(2)?,"turnId":r.get::<_,String>(3)?
    }),r.get::<_,String>(4)?))).optional()?;
    let Some((mut value,stored))=row else{return Ok(None)};
    ensure!(digest.is_none_or(|d|d==stored),"Clave reutilizada con otro contenido");
    if value["state"]=="starting" || value["state"]=="unknown" {
        let id=value["sessionId"].as_str().unwrap();
        reconcile(db,Some(id),false)?;
        value["state"]=json!(db.query_row("SELECT state FROM orchestration_launches WHERE child_id=?",[id],|r|r.get::<_,String>(0))?);
    }
    Ok(Some(value))
}

#[path="orchestration_messages.rs"]
pub mod messages;
