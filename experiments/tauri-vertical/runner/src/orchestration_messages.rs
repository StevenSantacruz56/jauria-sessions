//! Separate from provider history. Receipts outlive their payloads.
use anyhow::{Result,ensure};
use rusqlite::{Connection,OptionalExtension,params};
use serde_json::{Value,json};
use sha2::{Digest,Sha256};

pub const SCHEMA:&str="
CREATE TABLE orchestration_messages(
 seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
 sender TEXT NOT NULL, child TEXT NOT NULL REFERENCES orchestration_links(child_id),
 key_hash TEXT NOT NULL,digest TEXT NOT NULL,body TEXT CHECK(length(CAST(body AS BLOB)) BETWEEN 1 AND 8192),
 generation INTEGER NOT NULL,epoch INTEGER NOT NULL,blocking_turn TEXT,turn TEXT UNIQUE,
 state TEXT NOT NULL CHECK(state IN ('queued','uncertain','delivered','suspended','expired')),
 reason TEXT,created INTEGER NOT NULL DEFAULT(unixepoch()),updated INTEGER NOT NULL DEFAULT(unixepoch()),
 UNIQUE(sender,key_hash), CHECK((state='queued')=(body IS NOT NULL)));
CREATE UNIQUE INDEX orchestration_one_per_completion ON orchestration_messages(child,blocking_turn) WHERE turn IS NOT NULL;
CREATE INDEX orchestration_latest ON orchestration_messages(child,seq);
CREATE INDEX orchestration_fifo ON orchestration_messages(child,state,seq);
CREATE TABLE orchestration_results(
 cursor INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,
 child TEXT NOT NULL REFERENCES orchestration_links(child_id),turn TEXT NOT NULL UNIQUE,
 status TEXT NOT NULL CHECK(status IN ('completed','failed','blocked','partial','success')),body TEXT CHECK(length(CAST(body AS BLOB)) BETWEEN 1 AND 8192),
 key_hash TEXT NOT NULL,digest TEXT NOT NULL,created INTEGER NOT NULL DEFAULT(unixepoch()),UNIQUE(child,key_hash));
CREATE INDEX orchestration_result_page ON orchestration_results(child,cursor);
CREATE TABLE orchestration_events(
 cursor INTEGER PRIMARY KEY AUTOINCREMENT,child TEXT NOT NULL REFERENCES orchestration_links(child_id),
 generation INTEGER NOT NULL,turn TEXT NOT NULL UNIQUE,native TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind='turn/completed'),outcome TEXT NOT NULL CHECK(outcome IN ('completed','failed','interrupted')),
 created INTEGER NOT NULL DEFAULT(unixepoch()),UNIQUE(child,generation,native));
CREATE INDEX orchestration_event_page ON orchestration_events(child,cursor);";

pub fn validate(db:&Connection)->Result<()>{
    fn definitions(db:&Connection)->Result<Vec<String>>{
        Ok(db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name IN ('orchestration_messages','orchestration_results','orchestration_events') AND sql IS NOT NULL ORDER BY name")?.query_map([],|r|r.get(0))?.collect::<rusqlite::Result<_>>()?)
    }
    let reference=Connection::open_in_memory()?;
    reference.execute_batch(SCHEMA)?;
    ensure!(definitions(db)?==definitions(&reference)?,"Unsupported messaging schema");
    ensure!(!db.query_row("SELECT EXISTS(SELECT 1 FROM orchestration_messages m LEFT JOIN orchestration_links l ON m.child=l.child_id AND m.sender=l.parent_id WHERE l.child_id IS NULL)
        OR (SELECT count(*) FROM orchestration_messages)>4096
        OR (SELECT count(*) FROM orchestration_events)>2048
        OR (SELECT count(*) FROM orchestration_results)>2048
        OR EXISTS(SELECT 1 FROM orchestration_messages WHERE state='queued' GROUP BY child HAVING count(*)>16)
        OR EXISTS(SELECT 1 FROM (SELECT child,turn FROM orchestration_results UNION ALL SELECT child,turn FROM orchestration_events) e LEFT JOIN model_turns t ON t.id=e.turn AND t.session_id=e.child WHERE t.id IS NULL)",[],|r|r.get::<_,bool>(0))?,"Invalid message ancestry or quota");
    Ok(())
}

pub fn expire(db:&Connection)->Result<()>{
    db.execute("UPDATE orchestration_messages SET body=NULL,state='expired',reason='expired',updated=unixepoch() WHERE state='queued' AND created<=unixepoch()-86400",[])?;
    db.execute("UPDATE orchestration_results SET body=NULL WHERE body IS NOT NULL AND created<=unixepoch()-86400",[])?;
    Ok(())
}

pub fn suspend(db:&Connection,id:Option<&str>,reason:&str)->Result<()>{
    db.execute("UPDATE orchestration_messages SET body=NULL,state='suspended',reason=CASE WHEN state='uncertain' THEN 'uncertain' ELSE ?2 END,updated=unixepoch() WHERE (?1 IS NULL OR sender=?1 OR child=?1) AND state IN ('queued','uncertain')",params![id,reason])?;
    Ok(())
}

pub fn purge(db:&Connection,id:&str)->Result<()>{
    suspend(db,Some(id),"purged")?;
    db.execute("UPDATE orchestration_results SET body=NULL WHERE child=?1 OR child IN (SELECT child_id FROM orchestration_links WHERE parent_id=?1)",[id])?;
    Ok(())
}

fn hash(data:&[u8])->String{format!("{:x}",Sha256::digest(data))}
pub fn permission(db:&Connection,id:&str)->Result<bool>{
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM provider_requests WHERE session_id=? AND status NOT IN ('delivered','invalidated'))",[id],|r|r.get(0))?)
}

pub fn notice(db:&Connection,id:&str)->Result<Option<String>>{
    let reason=db.query_row("SELECT CASE WHEN state IN ('queued','uncertain') THEN state ELSE reason END FROM orchestration_messages WHERE child=? ORDER BY (state='uncertain' OR reason IS 'uncertain') DESC,(state='queued') DESC,seq DESC LIMIT 1",[id],|r|r.get::<_,Option<String>>(0)).optional()?.flatten();
    if reason.as_deref()==Some("queued") && permission(db,id)? {return Ok(Some("permission_pending".into()))}
    Ok(reason)
}

pub fn enqueue(db:&Connection,parent:&str,child:&str,generation:i64,epoch:u64,args:&Value)->Result<Value>{
    let key=hash(args["idempotencyKey"].as_str().unwrap().as_bytes());
    let digest=hash(&serde_json::to_vec(args)?);
    let receipt=||->Result<Option<Value>>{
        let row=db.query_row("SELECT id,state,turn,digest,reason FROM orchestration_messages WHERE sender=? AND key_hash=?",params![parent,key],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,r.get::<_,String>(3)?,r.get::<_,Option<String>>(4)?))).optional()?;
        let Some((id,mut state,turn,old,reason))=row else{return Ok(None)};
        ensure!(old==digest,"Conflicto de clave");
        if state=="queued" && permission(db,child)?{state="permission_pending".into()}
        Ok(Some(json!({"messageId":id,"state":state,"turnId":turn,"reason":reason})))
    };
    if let Some(old)=receipt()?{return Ok(old)}
    let id=crate::native_sessions::new_uuid()?;
    ensure!(db.execute("INSERT INTO orchestration_messages(id,sender,child,key_hash,digest,body,generation,epoch,blocking_turn,state)
        SELECT ?1,?2,?3,?4,?5,?6,?7,?8,(SELECT id FROM model_turns WHERE session_id=?3 ORDER BY rowid DESC LIMIT 1),'queued'
        WHERE (SELECT count(*) FROM orchestration_messages WHERE child=?3 AND state='queued')<16 AND (SELECT count(*) FROM orchestration_messages)<4096",params![id,parent,child,key,digest,args["text"].as_str(),generation,i64::try_from(epoch)?])?==1,"Cuota de mensajes");
    Ok(receipt()?.unwrap())
}

// Only the head may consume a completion. Persist the actual predecessor,
// which may have changed while earlier entries were waiting.
pub fn reserve(db:&Connection,child:&str,id:&str,previous:&str,turn:&str)->Result<()>{
    let changed=db.execute("UPDATE orchestration_messages SET body=NULL,turn=?4,blocking_turn=?3,
        state='uncertain',reason='uncertain',updated=unixepoch()
        WHERE child=?1 AND id=?2 AND state='queued' AND created>unixepoch()-86400
        AND seq=(SELECT min(seq) FROM orchestration_messages WHERE child=?1 AND state='queued')
        AND EXISTS(SELECT 1 FROM orchestration_events e JOIN orchestration_links l ON l.child_id=e.child
        WHERE e.turn=?3 AND e.child=?1 AND e.generation=orchestration_messages.generation
        AND l.parent_id=orchestration_messages.sender AND e.outcome IN ('completed','failed'))
        AND NOT EXISTS(SELECT 1 FROM provider_requests WHERE session_id=?1 AND status NOT IN ('delivered','invalidated'))",
    params![child,id,previous,turn])?;
    ensure!(changed==1,"Sin fin confirmado o entrega bloqueada");
    Ok(())
}

pub fn completed(db:&Connection,child:&str,generation:i64,turn:&str,native:&str,outcome:&str)->Result<()>{
    db.execute("INSERT INTO orchestration_events(child,generation,turn,native,kind,outcome) VALUES(?,?,?,?,'turn/completed',?)",params![child,generation,turn,native,outcome])?;
    Ok(())
}

pub fn event(db:&Connection,child:&str,after:i64)->Result<Option<Value>>{
    Ok(db.query_row("SELECT cursor,turn,outcome FROM orchestration_events WHERE child=? AND cursor>? ORDER BY cursor LIMIT 1",params![child,after],|r|Ok(json!({"state":"completed","cursor":r.get::<_,i64>(0)?,"turnId":r.get::<_,String>(1)?,"outcome":r.get::<_,String>(2)?}))).optional()?)
}

pub fn sensitive(text:&str)->bool{
    if text.split(|c:char|!c.is_ascii_alphanumeric() && !matches!(c,'_'|'-'|'.')).any(|word|{
        word.starts_with("sk-")
            || word.starts_with("AKIA") || word.starts_with("ASIA")
            || (word.starts_with("eyJ") && word.matches('.').count()>=2)
            || (word.starts_with("AIza") && word.len()>=30)
    }){return true}
    let s=text.to_lowercase().replace([' ', '\t','\r','\n','"', '\''],"");
    ["privatekey","--password","--token","--secret","hooks.slack.com/services/","bearer","authorization:","authorization=","accesskeyid=","accesskeyid:","passwd:","pwd=","pwd:","x-api-key","x-gateway-verify","sk-proj-","sk-ant-","ghp_","gho_","ghs_","github_pat_","xoxb-","xoxp-","xoxa-","xoxs-","xapp-","ghu_","ghr_","glpat-","npm_","rk_live_","sk_live_","sk_test_","aws_secret_access_key","password=","password:","passwd=","secret=","secret:","token=","token:","api_key=","api_key:","apikey=","apikey:","api-key:","api-key=","cookie:"].iter().any(|p|s.contains(p))
        || s.split("://").skip(1).any(|part|part.split('/').next().is_some_and(|host|host.contains('@')))
}

pub fn report(db:&Connection,child:&str,generation:i64,args:&Value)->Result<Value>{
    let body=args["result"].as_str().unwrap();
    ensure!(!sensitive(body),"Resultado rechazado para revisión humana");
    let digest=hash(&serde_json::to_vec(args)?);
    let key=hash(args["idempotencyKey"].as_str().unwrap().as_bytes());
    if let Some((id,old))=db.query_row("SELECT id,digest FROM orchestration_results WHERE child=? AND key_hash=?",params![child,key],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()?{
        ensure!(old==digest,"Conflicto de clave");
        return Ok(json!({"resultId":id,"accepted":true}))
    }
    let turn=report_turn(db,child,generation,args)?;
    let id=crate::native_sessions::new_uuid()?;
    // A corrected report may replace a content-free rejection for this turn.
    let changed=db.execute("INSERT INTO orchestration_results(id,child,turn,status,body,key_hash,digest) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(turn) DO UPDATE SET cursor=excluded.cursor,id=excluded.id,status=excluded.status,body=excluded.body,
        key_hash=excluded.key_hash,digest=excluded.digest,created=unixepoch()
        WHERE orchestration_results.digest='withheld' AND orchestration_results.child=excluded.child",
        params![id,child,turn,args["status"].as_str(),body,key,digest])?;
    ensure!(changed==1,"Ya existe resultado para este turno");
    Ok(json!({"resultId":id,"accepted":true}))
}

fn report_turn(db:&Connection,child:&str,generation:i64,args:&Value)->Result<String>{
    let turn:String=db.query_row("SELECT t.id FROM model_turns t JOIN model_attempts a ON a.turn_id=t.id WHERE t.session_id=?1 AND a.generation=?2 AND t.native_turn_id IS NOT NULL AND (t.id=?3 OR t.native_turn_id=?3 OR (?3='current' AND t.status='running')) ORDER BY t.rowid DESC LIMIT 1",params![child,generation,args["turnId"].as_str()],|r|r.get(0))?;
    Ok(turn)
}

// Reserved non-hash marker. Never store the rejected text, its digest or the supplied key.
pub fn withhold(db:&Connection,child:&str,generation:i64,args:&Value)->Result<()>{
    let turn=report_turn(db,child,generation,args)?;
    db.execute("INSERT INTO orchestration_results(id,child,turn,status,key_hash,digest)
        VALUES(?1,?2,?3,'blocked','withheld:'||?3,'withheld') ON CONFLICT(turn) DO NOTHING",
        params![crate::native_sessions::new_uuid()?,child,turn])?;
    Ok(())
}

pub fn results(db:&Connection,child:&str,mut after:i64,mut bytes:usize)->Result<Value>{
    let mut items=vec![];
    let mut truncated=false;
    let mut stmt=db.prepare("SELECT cursor,id,turn,status,body FROM orchestration_results WHERE child=? AND cursor>? AND body IS NOT NULL AND created>unixepoch()-86400 ORDER BY cursor LIMIT 33")?;
    let mut rows=stmt.query(params![child,after])?;
    while let Some(r)=rows.next()?{
        let body:String=r.get(4)?;
        if body.len()>bytes || items.len()==32 {truncated=true;break}
        ensure!(!sensitive(&body),"Resultado en revisión");
        bytes-=body.len();
        after=r.get(0)?;
        items.push(json!({"resultId":r.get::<_,String>(1)?,"turnId":r.get::<_,String>(2)?,"status":r.get::<_,String>(3)?,"result":body,"untrusted":true}));
    }
    Ok(json!({"items":items,"nextCursor":after,"truncated":truncated}))
}

pub const REVIEWS:&str="CREATE TABLE orchestration_reviews(
 child TEXT PRIMARY KEY NOT NULL REFERENCES orchestration_links(child_id),
 cursor INTEGER NOT NULL CHECK(cursor>0))";

pub fn review(db:&Connection,id:&str,cursor:i64)->Result<bool>{
    let body:String=db.query_row("SELECT body FROM orchestration_results WHERE child=? AND cursor=?
        AND digest!='withheld' AND body IS NOT NULL AND created>unixepoch()-86400",params![id,cursor],|r|r.get(0))?;
    ensure!(!sensitive(&body),"Resultado retenido");
    Ok(db.execute("INSERT INTO orchestration_reviews(child,cursor) VALUES(?,?)
        ON CONFLICT(child) DO UPDATE SET cursor=excluded.cursor WHERE excluded.cursor>orchestration_reviews.cursor",
        params![id,cursor])?>0)
}

pub fn annotate(db:&Connection,row:&mut Value)->Result<()> {
    let id=row["id"].as_str().unwrap();
    let (unknown,held,pending)=db.query_row("SELECT
        EXISTS(SELECT 1 FROM orchestration_launches WHERE child_id=?1 AND state='unknown'),
        (SELECT max(cursor) FROM orchestration_results WHERE child=?1 AND digest='withheld'),
        (SELECT count(*) FROM orchestration_messages WHERE child=?1 AND state='queued' AND created>unixepoch()-86400)",
        [&id],|r|Ok((r.get::<_,bool>(0)?,r.get::<_,Option<i64>>(1)?,r.get::<_,i64>(2)?)))?;
    let (latest,reviewed)=db.query_row("SELECT
        (SELECT max(cursor) FROM orchestration_results WHERE child=?1 AND body IS NOT NULL AND digest!='withheld' AND created>unixepoch()-86400),
        (SELECT cursor FROM orchestration_reviews WHERE child=?1)",[id],
        |r|Ok((r.get::<_,Option<i64>>(0)?,r.get::<_,Option<i64>>(1)?)))?;
    if permission(db,id)? {row["permissionPending"]=json!(true);}
    if let Some(cursor)=latest {row["latestResult"]=json!(cursor);}
    if let Some(cursor)=reviewed {row["reviewedResult"]=json!(cursor);}
    if unknown {row["launchUnknown"]=json!(true);}
    if let Some(cursor)=held {row["withheld"]=json!(cursor);}
    if pending>0 {row["pending"]=json!(pending);}
    Ok(())
}

// Even cursors address receipts, odd cursors address declared results. No
// message body or idempotency material ever crosses the UI boundary.
pub fn detail(db:&Connection,id:&str,generation:&str,after:i64,limit:i64)->Result<Value>{
    let mut stmt=db.prepare("SELECT seq*2 AS position,id,'message',CASE WHEN state='queued' AND created<=unixepoch()-86400 THEN 'expired' ELSE state END,reason,NULL
        FROM orchestration_messages WHERE child=?1 AND seq*2>?2
        UNION ALL SELECT cursor*2+1,id,'result',status,CASE WHEN digest='withheld' THEN 'withheld' END,
        CASE WHEN created>unixepoch()-86400 THEN body END FROM orchestration_results WHERE child=?1 AND cursor*2+1>?2
        ORDER BY position LIMIT ?3")?;
    let mut rows=stmt.query(params![id,after,limit+1])?;
    let mut items=vec![];
    let mut cursor=after;
    let mut more=false;
    while let Some(row)=rows.next()? {
        if items.len()==limit as usize {more=true;break}
        cursor=row.get(0)?;
        let mut item=json!({"id":row.get::<_,String>(1)?,"kind":row.get::<_,String>(2)?,
            "state":row.get::<_,String>(3)?,"reason":row.get::<_,Option<String>>(4)?});
        if item["kind"]=="result" {
            item["untrusted"]=json!(true);
            if let Some(body)=row.get::<_,Option<String>>(5)? {
                if sensitive(&body){item["reason"]=json!("withheld");}
                else if item["reason"].is_null(){item["result"]=json!(body);item["resultCursor"]=json!(cursor/2);}
            }
        }
        items.push(item);
    }
    Ok(json!({"id":id,"generation":generation,"items":items,"nextCursor":cursor,"hasMore":more}))
}
