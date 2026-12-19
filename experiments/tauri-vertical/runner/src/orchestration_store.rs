//! Persistent human decisions and immutable depth-one ancestry. No event bodies.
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

// Epochs only increase and links are append-only. Read once per status snapshot.
pub fn revision(db:&Connection)->Result<i64>{
    Ok(db.query_row("SELECT coalesce(sum(epoch),0)+(SELECT count(*) FROM orchestration_links) FROM orchestration_grants",[],|r|r.get(0))?)
}
pub fn tree(db:&Connection)->Result<Value>{
    let roots=db.prepare("SELECT session_id,enabled,root_cwd,max_children FROM orchestration_grants ORDER BY session_id")?
        .query_map([],|r|Ok(json!({"id":r.get::<_,String>(0)?,"enabled":r.get::<_,bool>(1)?,"rootCwd":r.get::<_,String>(2)?,"maxChildren":r.get::<_,i64>(3)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let children=db.prepare("SELECT child_id,parent_id,root_id,provider,canonical_cwd FROM orchestration_links ORDER BY parent_id,child_id")?
        .query_map([],|r|Ok(json!({"id":r.get::<_,String>(0)?,"parentId":r.get::<_,String>(1)?,"rootId":r.get::<_,String>(2)?,"provider":r.get::<_,String>(3)?,"canonicalCwd":r.get::<_,String>(4)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"revision":revision(db)?,"roots":roots,"children":children}))
}

pub fn is_child(db:&Connection,id:&str)->Result<bool>{
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM orchestration_links WHERE child_id=?)",[id],|r|r.get(0))?)
}

pub fn epoch(db:&Connection,id:&str)->Result<i64>{
    Ok(db.query_row("SELECT coalesce((SELECT epoch FROM orchestration_grants WHERE session_id=?),0)",[id],|r|r.get(0))?)
}

pub fn revoke(db:&Connection,id:&str)->Result<()> {
    db.execute("UPDATE orchestration_grants SET enabled=0,epoch=epoch+1,updated_at=unixepoch() WHERE session_id=? AND enabled=1",[id])?;
    Ok(())
}

pub fn grant(db:&Connection,id:&str,cwd:&str,max:usize,identity:(i64,i64))->Result<()> {
    db.execute("INSERT INTO orchestration_grants VALUES (?,1,?,?,1,unixepoch(),?,?)
        ON CONFLICT(session_id) DO UPDATE SET enabled=1,epoch=epoch+1,updated_at=unixepoch(),
        max_children=excluded.max_children,root_cwd=excluded.root_cwd,root_dev=excluded.root_dev,root_ino=excluded.root_ino
        WHERE enabled=0 OR max_children<>excluded.max_children OR root_dev<>excluded.root_dev OR root_ino<>excluded.root_ino",
        params![id,cwd,max as i64,identity.0,identity.1])?;
    Ok(())
}
