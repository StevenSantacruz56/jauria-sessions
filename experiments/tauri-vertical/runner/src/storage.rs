use anyhow::{Result, bail, ensure, Context};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::path::Path;

pub const PAGE_BYTES: usize = 256 * 1024;
pub const PAGE_ROWS: usize = 256;

const SCHEMA_VERSION: i64 = 9;
pub const SESSION_METADATA_BYTES: usize = 2 * 1024 * 1024;
// Keep a global safety floor, plus transport-specific nonfinal growth reserves.
// Native terminal detail is clamped to 32 KiB by the runtime; legacy/structured
// sessions still need room for one maximum event and pid/dimensions growth.
const SESSION_METADATA_RESERVE: usize = 64 * 1024;
const NATIVE_METADATA_RESERVE: usize = 64 * 1024;
const LEGACY_METADATA_RESERVE: usize = PAGE_BYTES + 1024;
const CORE_SQL: &str = r#"CREATE TABLE IF NOT EXISTS sessions(
                id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL,
                status TEXT NOT NULL, pid INTEGER, rows INTEGER NOT NULL, cols INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS events(
                seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
                kind TEXT NOT NULL, data TEXT NOT NULL);"#;
// Exact pre-release v2 layout. We only migrate this known layout, never infer
// compatibility for hypothetical v1 metadata tables or same-named stale triggers.
const V2_SQL: &str = r#"CREATE INDEX IF NOT EXISTS session_states ON events(session_id,kind,seq);
                CREATE TABLE IF NOT EXISTS storage_meta(
                    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
                    output_encoded_bytes INTEGER NOT NULL, event_rows INTEGER NOT NULL,
                    max_output_encoded_bytes INTEGER NOT NULL, max_event_rows INTEGER NOT NULL,
                    lifecycle_reserve_rows INTEGER NOT NULL, output_rejected INTEGER NOT NULL DEFAULT 0);
                INSERT INTO storage_meta SELECT 1,
                    COALESCE(SUM(CASE WHEN kind='output' THEN length(CAST(data AS BLOB)) ELSE 0 END),0),
                    COUNT(*),134217728,200000,4096,0 FROM events HAVING NOT EXISTS(SELECT 1 FROM storage_meta);
                CREATE TRIGGER IF NOT EXISTS storage_insert_guard BEFORE INSERT ON events BEGIN
                    SELECT CASE WHEN (SELECT event_rows>=max_event_rows FROM storage_meta WHERE singleton=1)
                        THEN RAISE(ABORT,'Storage event row quota exhausted (lifecycle reserve included)') END;
                    SELECT CASE WHEN NEW.kind!='state' AND (SELECT event_rows>=max_event_rows-lifecycle_reserve_rows FROM storage_meta WHERE singleton=1)
                        THEN RAISE(ABORT,'Storage event row quota: lifecycle reserve protected; explicitly purge final history') END;
                    SELECT CASE WHEN NEW.kind='output' AND (SELECT output_encoded_bytes+length(CAST(NEW.data AS BLOB))>max_output_encoded_bytes FROM storage_meta WHERE singleton=1)
                        THEN RAISE(ABORT,'Storage output encoded byte quota; explicitly purge final history') END;
                END;
                CREATE TRIGGER IF NOT EXISTS storage_insert_count AFTER INSERT ON events BEGIN
                    UPDATE storage_meta SET event_rows=event_rows+1,
                        output_encoded_bytes=output_encoded_bytes+CASE WHEN NEW.kind='output' THEN length(CAST(NEW.data AS BLOB)) ELSE 0 END WHERE singleton=1;
                END;
                CREATE TRIGGER IF NOT EXISTS storage_delete_count AFTER DELETE ON events BEGIN
                    UPDATE storage_meta SET event_rows=event_rows-1,
                        output_encoded_bytes=output_encoded_bytes-CASE WHEN OLD.kind='output' THEN length(CAST(OLD.data AS BLOB)) ELSE 0 END WHERE singleton=1;
                END;
                CREATE TRIGGER IF NOT EXISTS storage_update_guard BEFORE UPDATE ON events BEGIN
                    SELECT CASE WHEN NEW.kind='output' AND (SELECT output_encoded_bytes
                        -CASE WHEN OLD.kind='output' THEN length(CAST(OLD.data AS BLOB)) ELSE 0 END
                        +length(CAST(NEW.data AS BLOB))>max_output_encoded_bytes FROM storage_meta WHERE singleton=1)
                        THEN RAISE(ABORT,'Storage output encoded byte quota') END;
                END;
                CREATE TRIGGER IF NOT EXISTS storage_update_count AFTER UPDATE ON events BEGIN
                    UPDATE storage_meta SET output_encoded_bytes=output_encoded_bytes
                        -CASE WHEN OLD.kind='output' THEN length(CAST(OLD.data AS BLOB)) ELSE 0 END
                        +CASE WHEN NEW.kind='output' THEN length(CAST(NEW.data AS BLOB)) ELSE 0 END WHERE singleton=1;
                END;"#;
const V3_SQL: &str = r#"CREATE INDEX IF NOT EXISTS session_states ON events(session_id,kind,seq);
CREATE TABLE storage_meta(
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    output_encoded_bytes INTEGER NOT NULL, event_rows INTEGER NOT NULL,
    max_output_encoded_bytes INTEGER NOT NULL, max_event_rows INTEGER NOT NULL,
    lifecycle_reserve_rows INTEGER NOT NULL, output_rejected INTEGER NOT NULL DEFAULT 0,
    physical_event_rows INTEGER NOT NULL, state_rows INTEGER NOT NULL);
CREATE TRIGGER storage_insert_guard BEFORE INSERT ON events BEGIN
    SELECT CASE WHEN NEW.kind NOT IN ('state','purged') AND
        (SELECT event_rows>=max_event_rows-lifecycle_reserve_rows FROM storage_meta WHERE singleton=1)
        THEN RAISE(ABORT,'Storage retained event quota: lifecycle writes exempt; explicitly purge final output') END;
    SELECT CASE WHEN NEW.kind='output' AND
        (SELECT output_encoded_bytes+length(CAST(NEW.data AS BLOB))>max_output_encoded_bytes FROM storage_meta WHERE singleton=1)
        THEN RAISE(ABORT,'Storage output encoded byte quota; explicitly purge final history') END;
END;
CREATE TRIGGER storage_insert_count AFTER INSERT ON events BEGIN
    UPDATE storage_meta SET physical_event_rows=physical_event_rows+1,
        event_rows=event_rows+(NEW.kind!='purged'),state_rows=state_rows+(NEW.kind='state'),
        output_encoded_bytes=output_encoded_bytes+CASE WHEN NEW.kind='output' THEN length(CAST(NEW.data AS BLOB)) ELSE 0 END WHERE singleton=1;
END;
CREATE TRIGGER storage_delete_count AFTER DELETE ON events BEGIN
    UPDATE storage_meta SET physical_event_rows=physical_event_rows-1,
        event_rows=event_rows-(OLD.kind!='purged'),state_rows=state_rows-(OLD.kind='state'),
        output_encoded_bytes=output_encoded_bytes-CASE WHEN OLD.kind='output' THEN length(CAST(OLD.data AS BLOB)) ELSE 0 END WHERE singleton=1;
END;
CREATE TRIGGER storage_update_guard BEFORE UPDATE ON events BEGIN
    SELECT CASE WHEN NEW.kind NOT IN ('state','purged') AND OLD.kind='purged' AND
        (SELECT event_rows>=max_event_rows-lifecycle_reserve_rows FROM storage_meta WHERE singleton=1)
        THEN RAISE(ABORT,'Storage retained event quota') END;
    SELECT CASE WHEN NEW.kind='output' AND (SELECT output_encoded_bytes
        -CASE WHEN OLD.kind='output' THEN length(CAST(OLD.data AS BLOB)) ELSE 0 END
        +length(CAST(NEW.data AS BLOB))>max_output_encoded_bytes FROM storage_meta WHERE singleton=1)
        THEN RAISE(ABORT,'Storage output encoded byte quota') END;
END;
CREATE TRIGGER storage_update_count AFTER UPDATE ON events BEGIN
    UPDATE storage_meta SET event_rows=event_rows+(NEW.kind!='purged')-(OLD.kind!='purged'),
        state_rows=state_rows+(NEW.kind='state')-(OLD.kind='state'),
        output_encoded_bytes=output_encoded_bytes
        -CASE WHEN OLD.kind='output' THEN length(CAST(OLD.data AS BLOB)) ELSE 0 END
        +CASE WHEN NEW.kind='output' THEN length(CAST(NEW.data AS BLOB)) ELSE 0 END WHERE singleton=1;
END;"#;
// v5 also budgets structured provider history as encoded output. Keep v3
// byte-for-byte for readonly migration preflight of shipped older profiles.
fn v5_sql()->String { V3_SQL.replace("kind='output'","kind IN ('output','provider')") }
const STORAGE_OBJECTS: [&str; 7] = ["storage_meta", "session_states",
    "storage_insert_guard", "storage_insert_count", "storage_delete_count",
    "storage_update_guard", "storage_update_count"];

/// Most counted rows one automatic purge ADDS: the observed native checkpoint
/// (only for a session cached by this generation) and the post-purge checkpoint
/// that marks the archive incomplete (only for native terminal sessions). The
/// `purged` markers are not counted. Each removed `output`/`provider` row frees
/// one, so a session is worth purging only with more saved rows than this.
pub const AUTO_PURGE_ROW_COST: i64 = 2;
/// `output`/`provider` rows of session ?1, counted only up to COST+1 (index seeks).
const SAVED_ROWS_SQL: &str = "SELECT COUNT(*) FROM (SELECT 1 FROM events WHERE session_id=?1 AND kind='output' UNION ALL SELECT 1 FROM events WHERE session_id=?1 AND kind='provider' LIMIT 3)";

/// Reason of the `purged` markers left by the rolling per-session trim
/// (`trim_session_output`); the checkpoint history says `session_rolling`.
pub const ROLLING_MARKER_REASON: &str = "session_rolling_history_trim";
/// Most `purged` rows one session may hold for the rolling trim to go on. A
/// session interleaved row by row with others leaves one marker per discarded
/// row (markers can only merge over adjacent seqs, or 1.4.0's validateSequence
/// breaks); past this the trim refuses and the session stops archiving as
/// before 1.4.1 (`session_quota`). 100,000 markers are ~8 MiB of JSON and, at
/// one small row per second, about a day of fully interleaved output after the
/// first trim.
pub const ROLLING_MARKER_CAP: i64 = 100_000;

/// Outcome of `trim_session_output`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Trim {
    pub rows: usize,
    pub bytes: usize,
    /// Last terminal frame index of the removed rows (0 when unknown).
    pub through: u64,
    /// Nothing removed: it would take the session past `ROLLING_MARKER_CAP`.
    pub capped: bool,
}

fn is_rolling_marker(data: &str) -> bool {
    data.contains(&format!("\"reason\":\"{ROLLING_MARKER_REASON}\""))
}
/// A rolling marker's JSON. Beside `purged-ranges-v1`'s firstSeq/lastSeq/reason
/// it carries `retainedFromFrame` (first frame this trim kept), so a reader does
/// not depend on a status that a later trim may already have outdated. 1.4.0
/// and 1.3.3 read only firstSeq/lastSeq of a marker and ignore the rest.
fn rolling_marker(first: i64, last: i64, retained: Option<u64>) -> String {
    match retained {
        Some(r) => format!("{{\"firstSeq\":{first},\"lastSeq\":{last},\"reason\":\"{ROLLING_MARKER_REASON}\",\"retainedFromFrame\":{r}}}"),
        None => format!("{{\"firstSeq\":{first},\"lastSeq\":{last},\"reason\":\"{ROLLING_MARKER_REASON}\"}}"),
    }
}
fn marker_retained(data: &str) -> Option<u64> {
    serde_json::from_str::<Value>(data).ok()?["retainedFromFrame"].as_u64()
}

/// Who removes saved output, recorded in the `purged` marker and the checkpoint.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Purge { Explicit, Compact, Automatic }
impl Purge {
    fn marker_reason(self) -> &'static str {
        match self { Purge::Explicit=>"explicit_history_purge", Purge::Compact=>"explicit_final_history_compaction", Purge::Automatic=>"automatic_history_purge" }
    }
    fn history_reason(self) -> &'static str {
        if self==Purge::Automatic {"automatic_purge"} else {"explicit_purge"}
    }
}

pub(crate) fn final_status(status: &str) -> bool {
    matches!(status, "exited"|"stopped"|"failed"|"interrupted"|"released")
}

pub(crate) fn normalized_sql(sql: &str) -> String {
    // Normalize SQL syntax only; string literals are case/whitespace sensitive
    // (e.g. kind='OUTPUT' must NEVER pass as the known kind='output' guard).
    let mut chars=sql.chars().peekable();
    let mut quote=None;
    let mut result=String::new();
    while let Some(ch)=chars.next() {
        if let Some(end)=quote {
            result.push(ch);
            if ch==end {
                if chars.peek()==Some(&end) { result.push(chars.next().unwrap()); }
                else { quote=None; }
            }
        } else if matches!(ch, '\''|'"'|'`'|'[') {
            quote=Some(if ch=='[' {']'} else {ch});
            result.push(ch);
        } else if !ch.is_whitespace() {
            result.push(ch.to_ascii_lowercase());
        }
    }
    result
}

fn validate_layout(db: &Connection, version: i64, existing: bool) -> Result<()> {
    if !existing {
        ensure!(version==0, "Unsupported storage layout: nonzero version without tables");
        return Ok(());
    }
    for (table, required) in [("sessions", vec!["id","title","kind","status","pid","rows","cols"]),
        ("events", vec!["seq","session_id","kind","data"])] {
        let cols = db.prepare(&format!("PRAGMA table_info({table})"))?.query_map([], |r| Ok((r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?,r.get::<_,i64>(5)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        ensure!(!cols.is_empty(), "Unsupported storage layout: missing {table}");
        let expected = if table=="sessions" {vec![("id","TEXT",0,1),("title","TEXT",1,0),("kind","TEXT",1,0),("status","TEXT",1,0),("pid","INTEGER",0,0),("rows","INTEGER",1,0),("cols","INTEGER",1,0),("cwd","TEXT",0,0),("workspace","TEXT",0,0),("task_id","TEXT",0,0)]}
            else {vec![("seq","INTEGER",0,1),("session_id","TEXT",1,0),("kind","TEXT",1,0),("data","TEXT",1,0)]};
        for name in required {
            ensure!(cols.iter().any(|c| c.0==name), "Unsupported storage layout: missing {table}.{name}");
        }
        for col in &cols {
            ensure!(expected.iter().any(|e| col.0==e.0 && col.1.eq_ignore_ascii_case(e.1) && col.2==e.2 && col.3==e.3), "Unsupported storage layout: unexpected column {table}.{}",col.0);
        }
        if version>=2 { ensure!(cols.len()==expected.len(), "Unsupported storage layout: incomplete {table}"); }
    }
    if version<=1 {
        let index: Option<String>=db.query_row("SELECT (SELECT sql FROM sqlite_master WHERE name='session_states')",[],|r|r.get(0))?;
        if let Some(sql)=index {
            ensure!(normalized_sql(&sql)==normalized_sql("CREATE INDEX session_states ON events(session_id,kind,seq)"),
                "Unsupported storage layout: incompatible session_states index");
        }
        let ambiguous: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name LIKE 'storage_%' OR (type='trigger' AND tbl_name IN ('sessions','events')))", [], |r|r.get(0))?;
        ensure!(!ambiguous, "Unsupported storage layout: v0/v1 with storage metadata/triggers was never released; no compatibility inferred");
    } else {
        let expected = Connection::open_in_memory()?;
        expected.execute_batch(CORE_SQL)?;
        let v5=v5_sql();
        expected.execute_batch(if version==2 {V2_SQL} else if version>=5 {&v5} else {V3_SQL})?;
        for name in STORAGE_OBJECTS {
            let sql: Option<String> = db.query_row("SELECT (SELECT sql FROM sqlite_master WHERE name=?)", [name], |r|r.get(0))?;
            let reference: String = expected.query_row("SELECT sql FROM sqlite_master WHERE name=?", [name], |r|r.get(0))?;
            ensure!(sql.as_deref().is_some_and(|s|normalized_sql(s)==normalized_sql(&reference)), "Unsupported storage layout: incompatible definition of {name}");
        }
        let extra: i64 = db.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('sessions','events')", [], |r|r.get(0))?;
        ensure!(extra==5, "Unsupported storage layout: unexpected storage triggers");
        for name in ["projects","tasks","task_audit","task_workflow","task_artifacts","artifacts_task"] {
            let present: bool=db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name=?)",[name],|r|r.get(0))?;
            ensure!(present,"Unsupported storage layout: missing {name}");
        }
    }
    if version>=4 {crate::legacy_tasks::validate_verification_schema(db)?;}
    if version>=5 {crate::codex_store::validate_schema(db)?;}
    if version>=9 {
        let sql:String=db.query_row("SELECT sql FROM sqlite_master WHERE name='orchestration_reviews'",[],|r|r.get(0))?;
        ensure!(sql==crate::orchestration_store::messages::REVIEWS,"Unsupported review schema");
    }
    if version>=8 {crate::orchestration_store::messages::validate(db)?;}
    if version>=7 {crate::orchestration_store::validate_launches(db)?;}
    if version>=6 {crate::orchestration_store::validate_schema(db)?;}
    Ok(())
}

// Validate the serialized wire representation, including JSON escaping and the
// page envelope. Worst-case sequence width makes this safe for the next insert.
/// The kinds a session has, by index seeks (one MIN per kind) instead of a scan of its rows.
type Row = (i64, String, String, String);
const SESSION_KINDS_SQL: &str = "WITH RECURSIVE k(kind) AS (
    SELECT MIN(kind) FROM events WHERE session_id=?1
    UNION ALL SELECT (SELECT MIN(kind) FROM events WHERE session_id=?1 AND kind>k.kind) FROM k WHERE k.kind IS NOT NULL)
    SELECT kind FROM k WHERE kind IS NOT NULL";
fn session_events_sql(kinds: usize) -> String {
    if kinds == 0 { return "SELECT seq,session_id,kind,data FROM events WHERE session_id=?1 AND seq>?2 AND 0 LIMIT ?3".into(); }
    let parts: Vec<String> = (0..kinds).map(|i| format!(
        "SELECT * FROM (SELECT seq,session_id,kind,data FROM events WHERE session_id=?1 AND kind=?{} AND seq>?2 ORDER BY seq LIMIT ?3)", i + 4)).collect();
    format!("{} ORDER BY 1 LIMIT ?3", parts.join(" UNION ALL "))
}

fn validate_event(id: &str, kind: &str, data: &str) -> Result<()> {
    let event = json!({"seq":i64::MAX,"sessionId":id,"kind":kind,"data":data});
    ensure!(serde_json::to_vec(&json!({"events":[event],"lastSeq":i64::MAX,"hasMore":false}))?.len()<=PAGE_BYTES,
        "Serialized {kind} event exceeds history page byte limit");
    Ok(())
}


/// VACUUM INTO takes a consistent SQLite snapshot, including committed WAL data.
/// Private, exclusively created directory prevents overwrite/symlink races at the
/// destination. Retained backups are never automatically pruned.
fn backup_before_migration(db: &Connection, path: &Path) -> Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    ensure!(path != Path::new(":memory:"), "Cannot back up an existing in-memory schema");
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_nanos();
    let mut backup_dir = None;
    for attempt in 0..100 {
        let candidate = parent.join(format!(".storage-backup-{}-{stamp}-{attempt}", std::process::id()));
        match std::fs::DirBuilder::new().mode(0o700).create(&candidate) {
            Ok(()) => { backup_dir=Some(candidate); break; }
            Err(e) if e.kind()==std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e).context("Create private migration backup directory"),
        }
    }
    let dir = backup_dir.context("Cannot allocate migration backup directory")?;
    let dest = dir.join("before-migration.sqlite");
    db.execute("VACUUM INTO ?", [dest.to_str().context("Backup path is not UTF-8")?])
        .context("Consistent backup failed; migration refused")?;
    std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o600))?;
    // Sync both snapshot and its directory entry before any migration writes.
    std::fs::File::open(&dest)?.sync_all()?;
    std::fs::File::open(&dir)?.sync_all()?;
    std::fs::File::open(parent)?.sync_all()?;
    Ok(())
}

pub struct Store(pub Connection);

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let mut db = Connection::open(path)?;
        db.busy_timeout(std::time::Duration::from_secs(2))?;
        let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        ensure!((0..=SCHEMA_VERSION).contains(&version), "Unsupported storage schema {version}; supported through {SCHEMA_VERSION}");
        let existing: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%')", [], |r| r.get(0))?;
        // Read-only preflight BEFORE backup, journal changes or recovery SQL.
        validate_layout(&db, version, existing)?;
        if version < SCHEMA_VERSION && existing { backup_before_migration(&db, path)?; }
        // The Codex ledger relies on foreign keys; the retired task schema used
        // to enable them. Keep that per-connection setting explicit.
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;")?;
        // Retired Git task tables keep their layout for compatibility; DDL only.
        crate::legacy_tasks::init(&db)?;
        if version < 3 {
            let limits = if version==2 {
                db.query_row("SELECT max_output_encoded_bytes,max_event_rows,lifecycle_reserve_rows FROM storage_meta WHERE singleton=1", [], |r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?)))?
            } else {(128*1024*1024,200_000,4096)};
            let rejected = if version==2 { db.query_row("SELECT output_rejected FROM storage_meta WHERE singleton=1",[],|r|r.get::<_,bool>(0))? } else {false};
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            tx.execute_batch(CORE_SQL)?;
            let columns = tx.prepare("PRAGMA table_info(sessions)")?.query_map([], |r| r.get::<_,String>(1))?.collect::<rusqlite::Result<Vec<_>>>()?;
            for column in ["cwd", "workspace", "task_id"] {
                if !columns.iter().any(|c| c==column) { tx.execute_batch(&format!("ALTER TABLE sessions ADD COLUMN {column} TEXT"))?; }
            }
            if version==2 {
                for name in &STORAGE_OBJECTS[2..] { tx.execute_batch(&format!("DROP TRIGGER {name}"))?; }
                tx.execute_batch("DROP TABLE storage_meta")?;
            }
            tx.execute_batch(V3_SQL)?;
            // One census on migration only. Normal output writes use O(1) triggers.
            tx.execute("INSERT INTO storage_meta SELECT 1,
                COALESCE(SUM(CASE WHEN kind='output' THEN length(CAST(data AS BLOB)) ELSE 0 END),0),
                COALESCE(SUM(kind!='purged'),0),?,?,?,?,COUNT(*),COALESCE(SUM(kind='state'),0) FROM events",
                params![limits.0,limits.1,limits.2,rejected])?;
            tx.pragma_update(None,"user_version",3)?;
            tx.commit()?;
        }
        if version < 5 {
            let tx=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            crate::codex_store::init(&tx)?;
            for name in &STORAGE_OBJECTS[2..] {tx.execute_batch(&format!("DROP TRIGGER {name}"))?;}
            let v5=v5_sql();
            let triggers=v5.find("CREATE TRIGGER").context("Missing v5 storage guards")?;
            tx.execute_batch(&v5[triggers..])?;
            tx.execute("UPDATE storage_meta SET output_encoded_bytes=(SELECT COALESCE(sum(CASE WHEN kind IN ('output','provider') THEN length(CAST(data AS BLOB)) ELSE 0 END),0) FROM events)",[])?;

            // Before schema5 no handoff-open effect existed. Label old tombstones
            // so a 1.3.x runner that reopens this profile can still distinguish
            // them from lost handoff reservations. Part of the v5 migration only.
            tx.execute("UPDATE task_artifacts SET payload=json_set(payload,'$.originalKind','legacy_pre_handoff') WHERE kind='purged' AND json_type(payload,'$.originalKind') IS NULL",[])?;
            tx.pragma_update(None,"user_version",5)?;
            tx.commit()?;
        } else if version>=8 {
            crate::codex_store::init(&db)?;
        }
        if version < 6 {
            let tx=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if version==5 {crate::codex_store::init(&tx)?;}
            tx.execute_batch(crate::orchestration_store::SCHEMA)?;
            validate_layout(&tx,6,true)?;
            tx.pragma_update(None,"user_version",6)?;
            tx.commit()?;
        }
        if version < 7 {
            let tx=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if version==6 {crate::codex_store::init(&tx)?;}
            tx.execute_batch(crate::orchestration_store::LAUNCH_SCHEMA)?;
            validate_layout(&tx,7,true)?;
            tx.pragma_update(None,"user_version",7)?;
            tx.commit()?;
        }
        if version<8 {
            let tx=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if version==7 {crate::codex_store::init(&tx)?;}
            tx.execute_batch(crate::orchestration_store::messages::SCHEMA)?;
            validate_layout(&tx,8,true)?;
            tx.pragma_update(None,"user_version",8)?;
            tx.commit()?;
        }
        if version<9 {
            let tx=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            tx.execute_batch(crate::orchestration_store::messages::REVIEWS)?;
            validate_layout(&tx,9,true)?;
            tx.pragma_update(None,"user_version",SCHEMA_VERSION)?;
            tx.commit()?;
        }
        crate::orchestration_store::messages::expire(&db)?;
        crate::orchestration_store::messages::suspend(&db,None,"restart")?;
        crate::orchestration_store::reconcile(&db,None,true)?;
        let store=Self(db);
        store.retention()?; // Over-quota profiles open: admission is blocked, recovery is not.
        Ok(store)
    }

    /// Logical retention/admission budgets, NOT a disk or physical-row quota.
    /// eventRows excludes purged markers; state writes may exceed the budget so
    /// final/recovery transitions never fail because of retention row quotas.
    pub fn retention(&self) -> Result<Value> {
        let (metadata_bytes, admission_bytes)=Self::metadata_usage(&self.0)?;
        Ok(self.0.query_row("SELECT output_encoded_bytes,event_rows,max_output_encoded_bytes,max_event_rows,lifecycle_reserve_rows,output_rejected,physical_event_rows,state_rows FROM storage_meta WHERE singleton=1", [], |r| {
            let bytes: i64 = r.get(0)?;
            let rows: i64 = r.get(1)?;
            let max_bytes: i64 = r.get(2)?;
            let max_rows: i64 = r.get(3)?;
            let reserve: i64 = r.get(4)?;
            let rejected: bool = r.get(5)?;
            let physical: i64 = r.get(6)?;
            let states: i64 = r.get(7)?;
            Ok(json!({"schemaVersion":SCHEMA_VERSION,"messaging":{"contentTtlSeconds":86400,"maxPendingPerChild":16,"maxMessages":4096,"maxBodyBytes":8192,"maxResultsPerTurn":1},"outputEncodedBytes":bytes,"eventRows":rows,
                "retainedEventRows":rows,"physicalEventRows":physical,"purgedMarkerRows":physical-rows,"stateRows":states,
                "maxOutputEncodedBytes":max_bytes,"maxEventRows":max_rows,
                "lifecycleReserveRows":reserve,"outputRowLimit":max_rows-reserve,
                "lifecycleWritesExempt":true,"rowCountSemantics":"retained events excluding purged markers; lifecycle writes may exceed admission budget",
                "sessionMetadataBytes":metadata_bytes,"sessionMetadataAdmissionBytes":admission_bytes,
                "maxSessionMetadataBytes":SESSION_METADATA_BYTES,"sessionMetadataReserveBytes":SESSION_METADATA_RESERVE,
                "sessionMetadataReservePerMutableSessionBytes":{"nativeTerminal":NATIVE_METADATA_RESERVE,"legacyOrStructured":LEGACY_METADATA_RESERVE},
                "sessionMetadataNativeReserveCondition":"detail.terminalStream object and no app-server generation",
                "outputRejected":rejected,"atCapacity":rejected || bytes>=max_bytes || rows>=max_rows-reserve || admission_bytes>=SESSION_METADATA_BYTES,
                "automaticPurge":false,"gapProtocol":"purged-ranges-v1","secureErase":false,
                "scope":"logical output encoded bytes and retained event rows; excludes physical row/disk quota and task artifacts"}))
        })?)
    }

    fn metadata_usage(db: &Connection) -> Result<(usize,usize)> {
        let sessions=Self::sessions_from(db)?;
        let actual=serde_json::to_vec(&sessions)?.len();
        let reserved:usize=sessions.iter().filter(|s|!final_status(s["status"].as_str().unwrap_or("")))
            .map(|s|if s["detail"]["terminalStream"].is_object() && s["codex"]["generation"].is_null() {
                NATIVE_METADATA_RESERVE
            } else { LEGACY_METADATA_RESERVE }).sum();
        Ok((actual,actual+SESSION_METADATA_RESERVE+reserved))
    }

    fn check_metadata_update(db: &Connection, before_admission: usize) -> Result<()> {
        let (_,admission)=Self::metadata_usage(db)?;
        // Preserve every other live session's final-state reserve. Reopening a
        // final session adds a reserve just like initial admission. Legacy
        // over-budget profiles may reduce their total reserved budget.
        ensure!(admission<=SESSION_METADATA_BYTES || admission<=before_admission,
            "Serialized session metadata exceeds 2 MiB; event and session change rolled back");
        Ok(())
    }

    /// Call before spawn; output() still enforces quotas atomically at INSERT.
    pub fn ensure_capacity(&self) -> Result<()> {
        ensure!(!self.retention()?["atCapacity"].as_bool().context("Invalid retention counters")?,
            "Storage admission budget reached (output, retained rows or session metadata); explicitly purge final output where applicable");
        Ok(())
    }

    /// Native process custody requires durable metadata, not an output-history
    /// reservation. Logical history exhaustion must not disable a terminal.
    pub fn ensure_native_capacity(&self) -> Result<()> {
        ensure!(Self::metadata_usage(&self.0)?.1 < SESSION_METADATA_BYTES,
            "Serialized session metadata admission exceeds 2 MiB including lifecycle reserve");
        Ok(())
    }

    /// Classify the database error, not arbitrary diagnostic text. Only our
    /// shipped quota guards may turn a SQLite trigger rejection into `quota`.
    pub fn history_error_reason(error: &anyhow::Error) -> &'static str {
        if let Some(rusqlite::Error::SqliteFailure(code, Some(message))) = error.downcast_ref::<rusqlite::Error>() {
            if code.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_TRIGGER &&
                (message.starts_with("Storage retained event quota") || message.starts_with("Storage output encoded byte quota")) {
                return "quota";
            }
        }
        "io"
    }

    pub fn history_is_busy(error: &anyhow::Error) -> bool {
        matches!(error.downcast_ref::<rusqlite::Error>(), Some(rusqlite::Error::SqliteFailure(code,_))
            if matches!(code.code, rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked))
    }

    /// Explicit, atomic output-only purge. State/resize, sessions and task artifacts survive.
    /// A contiguous output run becomes one `purged` event at its LAST seq, with
    /// JSON-string data {firstSeq,lastSeq,reason}. Cursors inside a removed run
    /// still encounter its marker. Consumers must advance through these markers;
    /// they must never interpret a missing range as silently complete output.
    pub fn purge_history(&mut self, ids: &[String]) -> Result<Value> {
        self.purge_history_inner(ids,Purge::Explicit,None)?.context("Explicit purge result")
    }

    /// Automatic retention (1.4.1): the same output-only purge as `purge_history`
    /// for ONE session, marked `automatic_history_purge`. Revalidated inside the
    /// transaction: a session that is no longer final, or keeps fewer saved rows
    /// than `auto_purge_min_rows` asks for at that moment, is skipped without
    /// writing anything (`Ok(None)`). `observed` is this generation's cached native row;
    /// its checkpoint commits with the purge or not at all. Never compacts
    /// lifecycle history and never touches live or uncertain sessions. The
    /// result's `netFreedEventRows`/`netFreedOutputEncodedBytes` are the real
    /// change of the counted budget.
    pub fn auto_purge_final_output(&mut self, id: &str, observed: Option<&Value>) -> Result<Option<Value>> {
        self.purge_history_inner(&[id.to_owned()],Purge::Automatic,observed)
    }

    /// Automatic purge candidates, oldest first: sessions whose persisted status is
    /// final and that keep at least `auto_purge_min_rows` `output`/`provider` rows,
    /// ordered by the first `seq` of the session (when it started), with the id as
    /// tiebreak. The last `seq` or state is not a stable end date: renames,
    /// checkpoints and purges move it. Empty below the low watermark.
    pub fn auto_purge_candidates(&self) -> Result<Vec<String>> {
        let Some(min)=Self::auto_purge_min_rows_of(&self.0)? else { return Ok(Vec::new()) };
        let mut stmt=self.0.prepare(&format!("SELECT id FROM sessions s
            WHERE status IN ('exited','stopped','failed','interrupted','released')
              AND ({})>=?1
            ORDER BY (SELECT MIN(seq) FROM events WHERE session_id=s.id), id", SAVED_ROWS_SQL.replace("?1","s.id")))?;
        Ok(stmt.query_map([min],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<_>>()?)
    }

    /// Saved `output`/`provider` rows of one session (index range counts).
    pub fn saved_output_rows(&self, id: &str) -> Result<i64> {
        Ok(self.0.query_row("SELECT (SELECT COUNT(*) FROM events WHERE session_id=?1 AND kind='output')+(SELECT COUNT(*) FROM events WHERE session_id=?1 AND kind='provider')",[id],|r|r.get(0))?)
    }

    /// Purged ranges an output-only purge of this session would leave: runs of its
    /// `output`/`provider` rows with consecutive seqs (the same grouping as the purge).
    pub fn purge_ranges(&self, id: &str) -> Result<i64> {
        Ok(self.0.query_row("SELECT COUNT(DISTINCT run) FROM (SELECT seq-row_number() OVER (ORDER BY seq) AS run
            FROM events WHERE session_id=?1 AND kind IN ('output','provider'))",[id],|r|r.get(0))?)
    }

    /// How many saved rows a victim needs now, from the dimension that presses:
    /// - rows at or above 60 %: more than `AUTO_PURGE_ROW_COST`, so each purge
    ///   lowers rows net (a session of 1 or 2 rows could only add rows);
    /// - only bytes at or above 60 %: any saved row frees bytes, provided rows stay
    ///   below 60 % even after the worst-case `AUTO_PURGE_ROW_COST` added rows.
    ///   Bytes-driven purges can therefore raise rows to the low watermark at
    ///   most, never to the 80 % that triggers a pass, and from there on only
    ///   sessions that free rows net qualify;
    /// - both below 60 %: none (`None`), the pass is done.
    fn auto_purge_min_rows_of(db: &Connection) -> Result<Option<i64>> {
        let (rows,row_limit,bytes,byte_limit,_)=Self::usage_of(db)?;
        let (row_limit,byte_limit)=(row_limit.max(1),byte_limit.max(1));
        let rows_hot=rows*5>=row_limit*3;
        let bytes_hot=bytes*5>=byte_limit*3;
        Ok(if !rows_hot && !bytes_hot { None }
            else if rows_hot || (rows+AUTO_PURGE_ROW_COST)*5>=row_limit*3 { Some(AUTO_PURGE_ROW_COST+1) }
            else { Some(1) })
    }

    /// Retained output rows and encoded bytes against their effective quotas
    /// (`outputRowLimit`, `maxOutputEncodedBytes`), plus the rejection flag.
    fn usage(&self) -> Result<(i64,i64,i64,i64,bool)> { Self::usage_of(&self.0) }
    fn usage_of(db: &Connection) -> Result<(i64,i64,i64,i64,bool)> {
        Ok(db.query_row("SELECT event_rows,max_event_rows-lifecycle_reserve_rows,output_encoded_bytes,max_output_encoded_bytes,output_rejected FROM storage_meta WHERE singleton=1",[],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?)
    }

    /// One primary-key read, cheap enough after every archived batch: rows OR
    /// bytes at 80 % of their effective quota, or output already rejected.
    pub fn history_pressure(&self) -> Result<bool> {
        let (rows,row_limit,bytes,byte_limit,rejected)=self.usage()?;
        Ok(rejected || rows*5>=row_limit.max(1)*4 || bytes*5>=byte_limit.max(1)*4)
    }

    /// The automatic purge stops once rows AND bytes are below 60 %.
    pub fn below_low_watermark(&self) -> Result<bool> {
        let (rows,row_limit,bytes,byte_limit,_)=self.usage()?;
        Ok(rows*5<row_limit.max(1)*3 && bytes*5<byte_limit.max(1)*3)
    }

    /// Separate, destructive authorization boundary: caller MUST obtain a distinct
    /// confirmation for full final-session history compaction, not reuse consent
    /// for output-only purge. Never called by admission, open or purge_history.
    /// Retains the latest state event, session metadata and all existing markers.
    /// Older state/resize/output runs become explicit markers; no foreign seq is
    /// covered. This is the escape for retained state/resize-only row exhaustion.
    pub fn compact_final_history(&mut self, ids: &[String]) -> Result<Value> {
        self.purge_history_inner(ids,Purge::Compact,None)?.context("Compaction result")
    }

    /// Rolling per-session trim (1.4.1): drops the OLDEST `provider` rows of one
    /// session, live or not, until at least `free_rows` rows AND `free_bytes`
    /// encoded bytes are gone (or none is left), in ONE immediate transaction.
    /// The removed rows become `purged` markers exactly as an output-only purge
    /// leaves them (one per run of adjacent seqs, `purged-ranges-v1`), with the
    /// reason `ROLLING_MARKER_REASON`. When the first run starts right after a
    /// rolling marker of this session, that marker is folded into the new one,
    /// so a session that is not interleaved keeps a single marker. Never touches
    /// `state`/`resize` rows, other sessions or the latest checkpoint: the caller
    /// (the archive writer) checkpoints its own history afterwards.
    /// Returns the freed rows, freed encoded bytes and the last terminal frame
    /// index of the removed rows (0 when it is not a terminal frames row).
    pub fn trim_session_output(&mut self, id: &str, free_rows: usize, free_bytes: usize) -> Result<Trim> {
        let tx = self.0.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut selected: Vec<(i64, i64)> = Vec::new();
        let (mut rows, mut bytes) = (0usize, 0usize);
        {
            let mut stmt = tx.prepare_cached("SELECT seq,length(CAST(data AS BLOB)) FROM events WHERE session_id=? AND kind='provider' ORDER BY seq")?;
            let mut query = stmt.query([id])?;
            while rows < free_rows || bytes < free_bytes {
                let Some(row) = query.next()? else { break };
                let (seq, len): (i64, i64) = (row.get(0)?, row.get(1)?);
                selected.push((seq, len));
                rows += 1;
                bytes += len as usize;
            }
        }
        let Some(&(last_seq, _)) = selected.last() else { return Ok(Trim::default()) };
        // Hard bound on marker rows (index count on session_states): refuse
        // rather than let an interleaved session grow markers without limit.
        let markers: i64 = tx.query_row("SELECT COUNT(*) FROM events WHERE session_id=? AND kind='purged'", [id], |r| r.get(0))?;
        let runs = 1 + selected.windows(2).filter(|w| w[1].0 != w[0].0 + 1).count() as i64;
        if markers + runs > ROLLING_MARKER_CAP { return Ok(Trim { capped: true, ..Trim::default() }); }
        let last_data: String = tx.query_row("SELECT data FROM events WHERE seq=?", [last_seq], |r| r.get(0))?;
        let through = serde_json::from_str::<Value>(&last_data).ok()
            .and_then(|v| v["params"]["frames"].as_array().and_then(|f| f.last()).and_then(|f| f["index"].as_u64()))
            .unwrap_or(0);
        validate_event(id,"purged",&rolling_marker(i64::MIN,i64::MIN,Some(u64::MAX)))?;
        let retained = (through > 0).then(|| through + 1);
        let mut index = 0;
        let mut first_run = true;
        while index < selected.len() {
            let mut end = index;
            while end + 1 < selected.len() && selected[end + 1].0 == selected[end].0 + 1 { end += 1; }
            let (mut first, last) = (selected[index].0, selected[end].0);
            if first_run {
                // Fold the previous rolling marker of this session when it ends right before.
                let previous: Option<String> = tx.query_row("SELECT (SELECT data FROM events WHERE seq=? AND session_id=? AND kind='purged')", params![first - 1, id], |r| r.get(0))?;
                if let Some(range) = previous.and_then(|d| serde_json::from_str::<Value>(&d).ok()) {
                    if range["reason"] == ROLLING_MARKER_REASON && range["lastSeq"].as_i64() == Some(first - 1) {
                        if let Some(older) = range["firstSeq"].as_i64().filter(|f| *f > 0 && *f < first) {
                            tx.prepare_cached("DELETE FROM events WHERE seq=? AND +session_id=? AND kind='purged'")?.execute(params![first - 1, id])?;
                            first = older;
                        }
                    }
                }
                first_run = false;
            }
            let marker = rolling_marker(first, last, retained);
            if first < last { tx.prepare_cached("DELETE FROM events WHERE seq>=? AND seq<? AND +session_id=? AND kind!='purged'")?.execute(params![first,last,id])?; }
            tx.prepare_cached("UPDATE events SET kind='purged',data=? WHERE seq=? AND +session_id=? AND kind!='purged'")?
                .execute(params![marker,last,id])?;
            index = end + 1;
        }
        tx.execute("UPDATE storage_meta SET output_rejected=0 WHERE singleton=1 AND output_encoded_bytes<max_output_encoded_bytes AND event_rows<max_event_rows-lifecycle_reserve_rows", [])?;
        tx.commit()?;
        Ok(Trim { rows, bytes, through, capped: false })
    }

    fn purge_history_inner(&mut self, ids: &[String], mode: Purge, observed: Option<&Value>) -> Result<Option<Value>> {
        let full_history=mode==Purge::Compact;
        let before_metadata=Self::metadata_usage(&self.0)?.1;
        let tx = self.0.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let (rows_before,_,bytes_before,_,_)=Self::usage_of(&tx)?;
        if mode==Purge::Automatic {
            let id=ids.first().context("Session id required")?;
            // The observed native row is checkpointed in THIS transaction, so a
            // purge that fails or is skipped leaves no extra state row behind.
            if let Some(row)=observed {
                let data=json!({"status":row["status"],"rows":row["rows"],"cols":row["cols"],"detail":row["detail"]}).to_string();
                validate_event(id,"state",&data)?;
                Self::checkpoint_in(&tx,id,row,&data)?;
            }
            // Revalidate under the write lock: the candidate list was read earlier.
            let status: Option<String>=tx.query_row("SELECT (SELECT status FROM sessions WHERE id=?)",[id],|r|r.get(0))?;
            // Same rule as the candidate list, on the counters as they are now.
            let saved: i64=tx.query_row(SAVED_ROWS_SQL,[id],|r|r.get(0))?;
            let min=Self::auto_purge_min_rows_of(&tx)?;
            if !status.as_deref().is_some_and(final_status) || min.is_none_or(|min|saved<min) { return Ok(None); }
        }
        // Validate the whole request before changing anything, including unknown IDs.
        for id in ids {
            let status: String = tx.query_row("SELECT status FROM sessions WHERE id=?", [id], |r| r.get(0))
                .with_context(|| format!("Unknown session {id}"))?;
            ensure!(final_status(&status),
                "Cannot purge live or uncertain session {id} ({status})");
        }
        let mut removed_bytes = 0i64;
        let mut removed_rows = 0i64;
        let mut retained_rows_freed = 0i64;
        let mut markers = 0usize;
        for id in ids {
            crate::orchestration_store::messages::purge(&tx,id)?;
            // Group by actual adjacent global seqs: never hide another session or lifecycle.
            let runs = tx.prepare("SELECT MIN(seq),MAX(seq),SUM(CASE WHEN kind IN ('output','provider') THEN length(CAST(data AS BLOB)) ELSE 0 END),COUNT(*) FROM
                (SELECT seq,data,kind,seq-row_number() OVER (ORDER BY seq) AS run FROM events
                    WHERE session_id=?1 AND kind!='purged' AND (?2 OR kind IN ('output','provider'))
                    AND (NOT ?2 OR seq!=COALESCE((SELECT MAX(seq) FROM events WHERE session_id=?1 AND kind='state'),-1)))
                GROUP BY run ORDER BY MIN(seq)")?.query_map(params![id,full_history], |r| Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            // The widest marker this session can get, validated once instead of per run.
            validate_event(id,"purged",&format!("{{\"firstSeq\":{},\"lastSeq\":{},\"reason\":\"{}\"}}",i64::MIN,i64::MIN,mode.marker_reason()))?;
            for (first,last,bytes,count) in runs {
                // Same bytes as json!({firstSeq,lastSeq,reason}) (sorted keys), without
                // building a Value per run; its size is bounded and checked below.
                let marker=format!("{{\"firstSeq\":{first},\"lastSeq\":{last},\"reason\":\"{}\"}}",mode.marker_reason());
                // `+session_id` keeps SQLite on the seq (rowid) range: with the
                // session_states index it scanned all of the session's rows for
                // every run, quadratic for interleaved output.
                if first<last { tx.prepare_cached("DELETE FROM events WHERE seq>=? AND seq<? AND +session_id=? AND kind!='purged'")?.execute(params![first,last,id])?; }
                tx.prepare_cached("UPDATE events SET kind='purged',data=? WHERE seq=? AND +session_id=? AND kind!='purged'")?
                    .execute(params![marker,last,id])?;
                removed_bytes += bytes;
                removed_rows += count-1;
                retained_rows_freed += count;
                markers += 1;
            }
            // A successful purge must never leave the latest native checkpoint
            // claiming that deleted terminal frames are a complete archive.
            let saved: Option<String>=tx.query_row("SELECT (SELECT data FROM events WHERE session_id=? AND kind='state' ORDER BY seq DESC LIMIT 1)",[id],|r|r.get(0))?;
            if let Some(saved)=saved {
                let mut state:Value=serde_json::from_str(&saved)?;
                if state["detail"]["terminalStream"].is_object() {
                    let stream=&mut state["detail"]["terminalStream"];
                    stream["revision"]=json!(stream["revision"].as_u64().unwrap_or(0)+1);
                    stream["durableFrame"]=json!(0);
                    stream["history"]["state"]=json!("incomplete");
                    stream["history"]["reason"]=json!(mode.history_reason());
                    stream["history"]["fromFrame"]=json!(1);
                    stream["history"]["durableFrame"]=json!(0);
                    // Nothing is retained any more: a rolling trim's start no longer applies.
                    if let Some(history)=stream["history"].as_object_mut() { history.remove("retainedFromFrame"); }
                    state["detail"]["history"]=state["detail"]["terminalStream"]["history"].clone();
                    let data=state.to_string();validate_event(id,"state",&data)?;
                    tx.execute("INSERT INTO events(session_id,kind,data) VALUES(?,'state',?)",params![id,data])?;
                }
            }
        }
        Self::check_metadata_update(&tx,before_metadata)?;
        if retained_rows_freed > 0 {
            tx.execute("UPDATE storage_meta SET output_rejected=0 WHERE singleton=1 AND output_encoded_bytes<max_output_encoded_bytes AND event_rows<max_event_rows-lifecycle_reserve_rows", [])?;
        }
        // Net change of the counted budget (triggers): output rows removed minus
        // the state rows this transaction added. What the automatic pass reports.
        let (rows_after,_,bytes_after,_,_)=Self::usage_of(&tx)?;
        tx.commit()?;
        Ok(Some(json!({"purgedOutputEncodedBytes":removed_bytes,"removedEventRows":removed_rows,
            "netFreedEventRows":rows_before-rows_after,"netFreedOutputEncodedBytes":bytes_before-bytes_after,
            "freedRetainedEventRows":retained_rows_freed,"removedPhysicalEventRows":removed_rows,
            "compactedLifecycleHistory":full_history,"purgedRanges":markers,"replayRequired":markers>0,"replayAfter":0,"retention":self.retention()?})))
    }

    #[cfg(test)]
    pub fn set_test_limits(&self, bytes: i64, rows: i64, reserve: i64) -> Result<()> {
        ensure!(bytes>0 && rows>reserve && reserve>0,"Invalid test limits");
        self.0.execute("UPDATE storage_meta SET max_output_encoded_bytes=?,max_event_rows=?,lifecycle_reserve_rows=?,output_rejected=0 WHERE singleton=1",params![bytes,rows,reserve])?;
        Ok(())
    }

    pub fn sessions(&self) -> Result<Vec<Value>> { Self::sessions_from(&self.0) }

    pub fn sessions_with_live(&self, live: &[Value]) -> Result<Vec<Value>> {
        let mut sessions=self.sessions()?;
        for value in live {
            if let Some(row)=sessions.iter_mut().find(|row|row["id"]==value["id"]) {
                for key in ["status","pid","rows","cols","detail","terminalStream","history"] {
                    if let Some(field)=value.get(key) {row[key]=field.clone();}
                }
            }
        }
        Ok(sessions)
    }

    fn sessions_from(db: &Connection) -> Result<Vec<Value>> {
        let mut stmt=db.prepare("SELECT id,title,kind,status,pid,rows,cols,cwd,workspace,task_id,
            (SELECT data FROM events WHERE session_id=sessions.id AND kind='state' ORDER BY seq DESC LIMIT 1),
            (SELECT generation FROM codex_sessions WHERE session_id=sessions.id),
            (SELECT native_thread_id FROM codex_sessions WHERE session_id=sessions.id),
            (SELECT status FROM codex_sessions WHERE session_id=sessions.id) FROM sessions ORDER BY rowid")?;
        Ok(stmt.query_map([],|r|{
            let generation=r.get::<_,Option<i64>>(11)?;
            Ok(json!({"id":r.get::<_,String>(0)?,"title":r.get::<_,String>(1)?,"kind":r.get::<_,String>(2)?,"status":r.get::<_,String>(3)?,
                "pid":r.get::<_,Option<u32>>(4)?,"rows":r.get::<_,u16>(5)?,"cols":r.get::<_,u16>(6)?,"cwd":r.get::<_,Option<String>>(7)?,"workspace":r.get::<_,Option<String>>(8)?,"taskId":r.get::<_,Option<String>>(9)?,
                "detail":r.get::<_,Option<String>>(10)?.and_then(|s|serde_json::from_str::<Value>(&s).ok()).map(|v|v["detail"].clone()),
                "transport":if generation.is_some(){"app-server"}else{"pty"},
                "codex":generation.map(|generation|json!({"generation":generation,"nativeThreadId":r.get::<_,Option<String>>(12).ok().flatten(),"status":r.get::<_,Option<String>>(13).ok().flatten()}))
            }))
        })?.collect::<rusqlite::Result<_>>()?)
    }

    pub fn session(&self, id: &str) -> Result<Option<Value>> {
        Ok(self.sessions()?.into_iter().find(|s| s["id"] == id))
    }

    /// Rename durable metadata only. Callers checkpoint observed native state
    /// first and fence their runtime cache revision when applying the result.
    /// History row/byte exhaustion must not prevent a metadata-only rename.
    pub fn rename_session(&mut self, id: &str, title: &str) -> Result<Value> {
        ensure!(!title.chars().any(char::is_control), "Session title must not contain control characters");
        let title=title.trim();
        ensure!(!title.is_empty(), "Session title must not be empty");
        ensure!(title.chars().count()<=120 && title.len()<=480,
            "Session title exceeds 120 Unicode characters or 480 bytes");
        let tx=self.0.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let before_admission=Self::metadata_usage(&tx)?.1;
        let mut session=Self::sessions_from(&tx)?.into_iter().find(|s|s["id"]==id)
            .context("Unknown session")?;
        session["title"]=json!(title);
        let data=session.to_string();
        validate_event(id,"state",&data)?;
        ensure!(tx.execute("UPDATE sessions SET title=? WHERE id=?",params![title,id])?==1,
            "Unknown session");
        tx.execute("INSERT INTO events(session_id,kind,data) VALUES(?,'state',?)",params![id,data])?;
        Self::check_metadata_update(&tx,before_admission)?;
        tx.commit()?;
        Ok(session)
    }

    pub fn last_seq(&self) -> Result<i64> {
        Ok(self.0.query_row("SELECT COALESCE(MAX(seq),0) FROM events", [], |r| r.get(0))?)
    }

    pub fn insert(&mut self, session:&Value)->Result<()> {self.insert_inner(session,false,false).map(|_|())}
    pub fn insert_native(&mut self, session:&Value)->Result<()> {self.insert_inner(session,false,true).map(|_|())}
    /// Session, model generation and the first replay event commit together.
    /// Other windows must know the transport before the first provider frame.
    pub fn insert_codex(&mut self,session:&Value)->Result<Value>{self.insert_inner(session,true,false)}
    fn insert_inner(&mut self,session:&Value,structured:bool,native:bool)->Result<Value>{
        self.insert_reserved(session,structured,native,|_|Ok(()))
    }
    pub fn insert_reserved(&mut self,session:&Value,structured:bool,native:bool,reserve:impl FnOnce(&Connection)->Result<()>)->Result<Value>{
        let id=session["id"].as_str().context("Session id required")?;
        if native { self.ensure_native_capacity()?; } else { self.ensure_capacity()?; }
        let tx=self.0.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute("INSERT INTO sessions(id,title,kind,status,pid,rows,cols,cwd,workspace,task_id) VALUES(?,?,?,?,?,?,?,?,?,?)",params![id,session["title"].as_str(),session["kind"].as_str(),session["status"].as_str(),session["pid"].as_i64(),session["rows"].as_i64(),session["cols"].as_i64(),session["cwd"].as_str(),session["workspace"].as_str(),session["taskId"].as_str()])?;
        reserve(&tx)?;
        let mut event=session.clone();
        let attached=if structured {
            let attached=crate::codex_store::attach_session(&tx,&json!({"sessionId":id,"expectedGeneration":0,"nativeThreadId":null}))?;
            event["transport"]=json!("app-server");event["codex"]=json!({"generation":attached["generation"],"nativeThreadId":null,"status":attached["status"]});attached
        }else{Value::Null};
        let data=event.to_string();validate_event(id,"state",&data)?;
        tx.execute("INSERT INTO events(session_id,kind,data) VALUES(?,'state',?)",params![id,data])?;
        let (_,admission)=Self::metadata_usage(&tx)?;ensure!(admission<=SESSION_METADATA_BYTES,"Serialized session metadata admission exceeds 2 MiB including lifecycle reserve");
        tx.commit()?;Ok(attached)
    }

    pub fn state(&mut self, id: &str, status: &str, extra: Value) -> Result<()> {
        let data=json!({"status":status,"detail":extra}).to_string();
        validate_event(id,"state",&data)?;
        let before=Self::metadata_usage(&self.0)?.1;
        let tx = self.0.transaction()?;
        ensure!(tx.execute("UPDATE sessions SET status=? WHERE id=?", params![status,id])?==1,"Unknown session");
        tx.execute("INSERT INTO events(session_id,kind,data) VALUES(?,'state',?)",params![id,data])?;
        Self::check_metadata_update(&tx,before)?;
        tx.commit()?;
        Ok(())
    }

    /// Persist the observed native lifecycle and geometry as one exempt state
    /// checkpoint. Applying a PTY resize never depends on this succeeding.
    pub fn native_checkpoint(&mut self, session: &Value) -> Result<()> {
        let id=session["id"].as_str().context("Session id required")?;
        let data=json!({"status":session["status"],"rows":session["rows"],"cols":session["cols"],"detail":session["detail"]}).to_string();
        validate_event(id,"state",&data)?;
        let before=Self::metadata_usage(&self.0)?.1;
        let tx=self.0.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        Self::checkpoint_in(&tx,id,session,&data)?;
        Self::check_metadata_update(&tx,before)?;
        tx.commit()?;
        Ok(())
    }

    /// The checkpoint rows of `native_checkpoint`, inside the caller's transaction.
    /// A stale revision (older, or same revision with less durable or no longer
    /// complete history) writes nothing.
    fn checkpoint_in(tx: &Connection, id: &str, session: &Value, data: &str) -> Result<()> {
        let prior:Option<String>=tx.query_row("SELECT (SELECT data FROM events WHERE session_id=? AND kind='state' ORDER BY seq DESC LIMIT 1)",[id],|r|r.get(0))?;
        if let Some(prior)=prior {
            let previous:Value=serde_json::from_str(&prior)?;
            let old=&previous["detail"]["terminalStream"];
            let new=&session["detail"]["terminalStream"];
            if old.is_object() && new.is_object() && old["generation"]==new["generation"] {
                let old_revision=old["revision"].as_u64().unwrap_or(0);
                let new_revision=new["revision"].as_u64().unwrap_or(0);
                if new_revision<old_revision || (new_revision==old_revision &&
                    (new["history"]["durableFrame"].as_u64().unwrap_or(0)<old["history"]["durableFrame"].as_u64().unwrap_or(0) ||
                        (old["history"]["state"]=="complete" && new["history"]["state"]!="complete"))) {
                    return Ok(());
                }
            }
        }
        ensure!(tx.execute("UPDATE sessions SET status=?,rows=?,cols=? WHERE id=?",params![session["status"].as_str(),session["rows"].as_i64(),session["cols"].as_i64(),id])?==1,"Unknown session");
        tx.execute("INSERT INTO events(session_id,kind,data) VALUES(?,'state',?)",params![id,data])?;
        Ok(())
    }

    pub fn restarting(&mut self,id:&str)->Result<()> {
        let data=json!({"status":"starting","pid":null,"detail":{"reason":"explicit reconnect; no message resend"}}).to_string();validate_event(id,"state",&data)?;
        let before=Self::metadata_usage(&self.0)?.1;let tx=self.0.transaction()?;
        ensure!(tx.execute("UPDATE sessions SET status='starting',pid=NULL WHERE id=?",[id])?==1,"Unknown session");
        tx.execute("INSERT INTO events(session_id,kind,data) VALUES(?,'state',?)",params![id,data])?;Self::check_metadata_update(&tx,before)?;tx.commit()?;Ok(())
    }

    pub fn activate(&mut self, id: &str, pid: u32) -> Result<()> {
        let detail=self.session(id)?.context("Unknown session")?["detail"].clone();
        let data=json!({"status":"running","pid":pid,"detail":detail}).to_string();
        validate_event(id,"state",&data)?;
        let before=Self::metadata_usage(&self.0)?.1;
        let tx = self.0.transaction()?;
        ensure!(tx.execute("UPDATE sessions SET status='running',pid=? WHERE id=?",params![pid,id])?==1,"Unknown session");
        tx.execute("INSERT INTO events(session_id,kind,data) VALUES(?,'state',?)",params![id,data])?;
        Self::check_metadata_update(&tx,before)?;
        tx.commit()?;
        Ok(())
    }

    pub fn resize(&mut self, id: &str, rows: u16, cols: u16) -> Result<()> {
        let data=json!({"rows":rows,"cols":cols}).to_string();
        validate_event(id,"resize",&data)?;
        let before=Self::metadata_usage(&self.0)?.1;
        let tx = self.0.transaction()?;
        ensure!(tx.execute("UPDATE sessions SET rows=?,cols=? WHERE id=?", params![rows,cols,id])?==1,"Unknown session");
        tx.execute("INSERT INTO events(session_id,kind,data) VALUES(?,'resize',?)",params![id,data])?;
        Self::check_metadata_update(&tx,before)?;
        tx.commit()?;
        Ok(())
    }

    pub fn output(&self, id: &str, data: &str) -> Result<()> {
        validate_event(id,"output",data)?;
        if let Err(error) = self.0.execute("INSERT INTO events(session_id,kind,data) VALUES(?,'output',?)", params![id,data]) {
            let error=anyhow::Error::from(error);
            if Self::history_error_reason(&error)=="quota" {
                let _ = self.0.execute("UPDATE storage_meta SET output_rejected=1 WHERE singleton=1", []);
            }
            return Err(error);
        }
        Ok(())
    }

    /// Structured text shares the same output-byte/row quotas as PTY output.
    pub fn provider_event(&mut self,id:&str,value:&Value)->Result<()> {
        let data=serde_json::to_string(value)?;validate_event(id,"provider",&data)?;
        if let Err(error)=self.0.execute("INSERT INTO events(session_id,kind,data) VALUES(?,'provider',?)",params![id,data]) {
            let error=anyhow::Error::from(error);
            if Self::history_error_reason(&error)=="quota" {let _=self.0.execute("UPDATE storage_meta SET output_rejected=1 WHERE singleton=1",[]);}
            return Err(error);
        }
        Ok(())
    }

    pub fn events(&self, after: i64, limit: usize) -> Result<Value> {
        if after < 0 || limit == 0 { bail!("invalid events cursor/limit"); }
        let mut stmt = self.0.prepare("SELECT seq,session_id,kind,data FROM events WHERE seq>? ORDER BY seq LIMIT ?")?;
        Self::event_page(stmt.query(params![after,(limit.min(PAGE_ROWS) + 1) as i64])?, after, limit)
    }

    /// The same page shape and limits as `events`, restricted to one session.
    /// One bounded seek per kind on the session_states index (session_id,kind,seq),
    /// merged by seq. Neither a scan of other sessions' rows (a sparse session in a
    /// full profile) nor a sort of this session's rows (a session with most of them).
    pub fn session_events(&self, id: &str, after: i64, limit: usize) -> Result<Value> {
        if after < 0 || limit == 0 { bail!("invalid events cursor/limit"); }
        ensure!(self.0.query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?)",[id],|r|r.get::<_,bool>(0))?, "Unknown session");
        let kinds: Vec<String> = self.0.prepare(SESSION_KINDS_SQL)?.query_map([id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        let fetch = (limit.min(PAGE_ROWS) + 1) as i64;
        let mut values: Vec<rusqlite::types::Value> = vec![id.to_owned().into(), after.into(), fetch.into()];
        values.extend(kinds.iter().cloned().map(Into::into));
        let mut stmt = self.0.prepare(&session_events_sql(kinds.len()))?;
        let rows: Vec<Row> = stmt.query_map(rusqlite::params_from_iter(values), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<rusqlite::Result<_>>()?;
        // Only the 1.4.1 window reads this op: a run of consecutive rolling
        // markers of this session comes back as ONE synthetic marker (seq and
        // lastSeq of the last, firstSeq of the first, same reason), so an
        // interleaved session needs a few pages, not one per discarded row.
        // `events` (what 1.4.0 replays and validates) keeps the real rows.
        let mut more = rows.len() as i64 == fetch;
        let mut out: Vec<Row> = Vec::with_capacity(rows.len());
        let mut i = 0;
        while i < rows.len() {
            if !(rows[i].2 == "purged" && is_rolling_marker(&rows[i].3)) { out.push(rows[i].clone()); i += 1; continue; }
            let first = serde_json::from_str::<Value>(&rows[i].3)?["firstSeq"].as_i64().unwrap_or(rows[i].0);
            let mut j = i;
            while j + 1 < rows.len() && rows[j + 1].2 == "purged" && is_rolling_marker(&rows[j + 1].3) { j += 1; }
            let mut last = rows[j].0;
            let mut retained = marker_retained(&rows[j].3);
            if j + 1 == rows.len() {
                // The run may go on past this fetch: follow it on the index.
                let (end, data, beyond) = self.rolling_run_end(id, last, &kinds)?;
                if let Some(data) = data { last = end; retained = marker_retained(&data); }
                more = beyond;
            }
            // The newest trim of the run says where the archive now starts.
            out.push((last, id.to_owned(), "purged".into(), rolling_marker(first, last, retained)));
            i = j + 1;
        }
        Self::event_page_rows(out, after, limit, more)
    }

    /// Where to start replaying one session so that its saved output after that
    /// point weighs at most `max_bytes` (sessionTailVersion 1). Output means the
    /// rows a purge removes (`output`/`provider`), weighed as stored (encoded
    /// bytes, the measure of `history_usage` and of the quotas).
    ///
    /// `after` is a `session_events` cursor: the seq of the newest saved output
    /// row left out, or 0 when everything fits (a full replay, as before). Other
    /// rows after it (state, resize, purge markers) are replayed as usual; rows a
    /// purge or rolling trim removed are not counted, they no longer exist.
    /// Totals are summed in SQLite (one index range per kind); only the tail that
    /// is kept is walked, newest first, one bounded seek per kind.
    pub fn session_tail_start(&self, id: &str, max_bytes: i64) -> Result<Value> {
        ensure!(max_bytes > 0, "invalid tail size");
        ensure!(self.0.query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?)",[id],|r|r.get::<_,bool>(0))?, "Unknown session");
        const SIZE: &str = "length(CAST(data AS BLOB))";
        let (rows, bytes): (i64, i64) = self.0.query_row(&format!(
            "SELECT (SELECT COUNT(*) FROM events WHERE session_id=?1 AND kind='output')+(SELECT COUNT(*) FROM events WHERE session_id=?1 AND kind='provider'),
                    (SELECT COALESCE(SUM({SIZE}),0) FROM events WHERE session_id=?1 AND kind='output')+(SELECT COALESCE(SUM({SIZE}),0) FROM events WHERE session_id=?1 AND kind='provider')"),
            [id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        let page = |after: i64, skipped_rows: i64, skipped_bytes: i64| json!({"after":after,"skippedFrames":skipped_rows,"skippedBytes":skipped_bytes,"totalBytes":bytes});
        if bytes <= max_bytes { return Ok(page(0, 0, 0)); }
        let sql = format!("SELECT seq,{SIZE} FROM events WHERE session_id=?1 AND kind=?2 ORDER BY seq DESC");
        let (mut output, mut provider) = (self.0.prepare(&sql)?, self.0.prepare(&sql)?);
        let (mut output, mut provider) = (output.query(params![id, "output"])?, provider.query(params![id, "provider"])?);
        let next = |rows: &mut rusqlite::Rows<'_>| -> Result<Option<(i64, i64)>> { Ok(match rows.next()? { Some(r) => Some((r.get(0)?, r.get(1)?)), None => None }) };
        let (mut a, mut b) = (next(&mut output)?, next(&mut provider)?);
        let (mut kept_rows, mut kept_bytes) = (0i64, 0i64);
        loop {
            // Newest first across both kinds (merge of two descending index scans).
            let (seq, size) = match (a, b) {
                (Some(x), Some(y)) if x.0 > y.0 => { a = next(&mut output)?; x }
                (Some(x), None) => { a = next(&mut output)?; x }
                (_, Some(y)) => { b = next(&mut provider)?; y }
                // Unreachable while bytes > max_bytes; kept for safety.
                (None, None) => return Ok(page(0, 0, 0)),
            };
            if kept_bytes + size > max_bytes { return Ok(page(seq, rows - kept_rows, bytes - kept_bytes)); }
            kept_rows += 1;
            kept_bytes += size;
        }
    }

    /// Last seq of the run of rolling markers of `id` that continues after
    /// `from`, and whether any event of the session follows it.
    fn rolling_run_end(&self, id: &str, from: i64, kinds: &[String]) -> Result<(i64, Option<String>, bool)> {
        let mut next: Option<i64> = None;
        for kind in kinds.iter().filter(|k| *k != "purged") {
            let seq: Option<i64> = self.0.query_row("SELECT MIN(seq) FROM events WHERE session_id=? AND kind=? AND seq>?", params![id, kind, from], |r| r.get(0))?;
            next = match (next, seq) { (Some(a), Some(b)) => Some(a.min(b)), (a, b) => a.or(b) };
        }
        let mut stmt = self.0.prepare("SELECT seq,data FROM events WHERE session_id=? AND kind='purged' AND seq>? AND seq<? ORDER BY seq")?;
        let mut rows = stmt.query(params![id, from, next.unwrap_or(i64::MAX)])?;
        let (mut last, mut data) = (from, None);
        while let Some(r) = rows.next()? {
            let text: String = r.get(1)?;
            if !is_rolling_marker(&text) { return Ok((last, data, true)); }
            last = r.get(0)?;
            data = Some(text);
        }
        Ok((last, data, next.is_some()))
    }

    /// Rolling trim as the archive says it (startup recovery after a crash
    /// between a trim and its checkpoint): when this session's markers include
    /// rolling ones, the first frame of its first provider row after them and
    /// the last frame of its last provider row. `None` without rolling markers.
    pub fn rolling_archive(&self, id: &str) -> Result<Option<(Option<u64>, u64)>> {
        let marker: Option<i64> = {
            let mut stmt = self.0.prepare("SELECT seq,data FROM events WHERE session_id=? AND kind='purged' ORDER BY seq DESC")?;
            let mut rows = stmt.query([id])?;
            let mut found = None;
            while let Some(r) = rows.next()? { if is_rolling_marker(&r.get::<_, String>(1)?) { found = Some(r.get(0)?); break; } }
            found
        };
        let Some(marker) = marker else { return Ok(None) };
        let frame = |sql: &str, last: bool| -> Result<Option<u64>> {
            let data: Option<String> = self.0.query_row(sql, params![id, marker], |r| r.get(0))?;
            Ok(data.and_then(|d| serde_json::from_str::<Value>(&d).ok()).and_then(|v| {
                let frames = v["params"]["frames"].as_array()?;
                (if last { frames.last() } else { frames.first() })?["index"].as_u64()
            }))
        };
        let first = frame("SELECT (SELECT data FROM events WHERE session_id=? AND kind='provider' AND seq>? ORDER BY seq LIMIT 1)", false)?;
        let last = frame("SELECT (SELECT data FROM events WHERE session_id=? AND kind='provider' AND seq>? ORDER BY seq DESC LIMIT 1)", true)?;
        Ok(Some((first, last.unwrap_or(0))))
    }

    /// What purging each session's saved output would free: its `output` and
    /// `provider` rows and their encoded bytes, the same rows purge removes.
    /// One scan of the table, read-only; sessions without saved output are omitted.
    pub fn history_usage(&self) -> Result<Value> {
        let mut stmt = self.0.prepare("SELECT session_id,COUNT(*),COALESCE(SUM(length(CAST(data AS BLOB))),0) FROM events WHERE kind IN('output','provider') GROUP BY session_id")?;
        let sessions = stmt.query_map([], |r| Ok(json!({"id":r.get::<_,String>(0)?,"rows":r.get::<_,i64>(1)?,"bytes":r.get::<_,i64>(2)?})))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json!({"sessions":sessions}))
    }

    fn event_page(mut rows: rusqlite::Rows<'_>, after: i64, limit: usize) -> Result<Value> {
        let mut items = Vec::new();
        while let Some(r) = rows.next()? { items.push((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)); }
        Self::event_page_rows(items, after, limit, false)
    }

    /// `more`: events exist beyond `items` (a page that fits all of them still says hasMore).
    fn event_page_rows(items: Vec<Row>, after: i64, limit: usize, more: bool) -> Result<Value> {
        let limit = limit.min(PAGE_ROWS);
        let mut events = Vec::new();
        let mut event_bytes = 0;
        let mut cursor = after;
        let mut has_more = false;
        let total = items.len();
        for (n, (seq, sid, kind, data)) in items.into_iter().enumerate() {
            let event = json!({"seq":seq,"sessionId":sid,"kind":kind,"data":data});
            let size = serde_json::to_vec(&event)?.len();
            let seq=event["seq"].as_i64().unwrap();
            let envelope=serde_json::to_vec(&json!({"events":[],"lastSeq":seq,"hasMore":false}))?.len();
            let candidate_bytes=envelope+event_bytes+size+events.len(); // commas between events
            if candidate_bytes > PAGE_BYTES && events.is_empty() {
                bail!("History event {seq} exceeds serialized page byte limit; legacy oversized event requires explicit repair/purge");
            }
            if events.len() == limit || candidate_bytes > PAGE_BYTES {
                has_more = true;
                break;
            }
            event_bytes += size;
            cursor = event["seq"].as_i64().unwrap();
            events.push(event);
            if n + 1 == total { has_more = more; }
        }
        Ok(json!({"events":events,"lastSeq":cursor,"hasMore":has_more}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_profiles_migrate_without_rewriting_history() -> Result<()> {
        let tmp=tempfile::tempdir()?;let path=tmp.path().join("legacy.sqlite");
        let db=Connection::open(&path)?;
        db.execute_batch("CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,pid INTEGER,rows INTEGER NOT NULL,cols INTEGER NOT NULL);
            CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL,kind TEXT NOT NULL,data TEXT NOT NULL);
            INSERT INTO sessions VALUES('old','old','fixture','exited',123,24,80);
            INSERT INTO events(session_id,kind,data) VALUES('old','output','aGVsbG8=');")?;
        drop(db);
        let store=Store::open(&path)?;
        assert_eq!(store.sessions()?[0]["cwd"],Value::Null);
        assert_eq!(store.sessions()?[0]["workspace"],Value::Null);
        assert_eq!(store.events(0,10)?["events"][0]["data"],"aGVsbG8=");
        drop(store);assert_eq!(Store::open(&path)?.last_seq()?,1);
        Ok(())
    }

    #[test]
    fn durable_cursor_and_byte_bounded_pages() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("db");
        let db = Store::open(&path)?;
        for _ in 0..40 { db.output("a", &"A".repeat(16384))?; }
        let page = db.events(0, 1000)?;
        assert!(serde_json::to_vec(&page)?.len() <= PAGE_BYTES);
        assert_eq!(page["hasMore"], true);
        let cursor = page["lastSeq"].as_i64().unwrap();
        drop(db);
        let db = Store::open(&path)?;
        assert_eq!(db.last_seq()?, 40);
        assert_eq!(db.events(cursor, 1)?["events"][0]["seq"], cursor + 1);
        db.output("a", "next")?;
        assert_eq!(db.last_seq()?, 41);
        assert!(db.events(-1, 1).is_err());
        assert!(db.events(0, 0).is_err());
        Ok(())
    }

    fn all_session_events(db: &Store, id: &str, limit: usize) -> Result<(Vec<Value>, usize)> {
        let (mut cursor, mut out, mut pages) = (0, Vec::new(), 0);
        loop {
            let page = db.session_events(id, cursor, limit)?;
            pages += 1;
            assert!(serde_json::to_vec(&page)?.len() <= PAGE_BYTES);
            let events = page["events"].as_array().unwrap();
            assert!(events.len() <= limit.min(PAGE_ROWS));
            for event in events { assert!(event["seq"].as_i64().unwrap() > cursor); cursor = event["seq"].as_i64().unwrap(); out.push(event.clone()); }
            assert_eq!(page["lastSeq"], cursor);
            if page["hasMore"] == false { break; }
            assert!(!events.is_empty());
        }
        Ok((out, pages))
    }

    #[test]
    fn purge_ranges_seek_the_seq_range_not_the_session_index() -> Result<()> {
        // With `session_id=?` SQLite chose the session_states index and walked all of
        // the session's rows for every range: quadratic for interleaved output
        // (188,000 interleaved rows took minutes; now about 3 s in release).
        let dir = tempfile::tempdir()?;
        let mut db = Store::open(&dir.path().join("db"))?;
        for id in ["a", "b"] { db.insert(&json!({"id":id,"title":id,"kind":"fixture","status":"running","rows":24,"cols":80}))?; }
        for _ in 0..2000 { db.output("a", "QQ==")?; db.output("b", "QQ==")?; }
        db.0.execute_batch("ANALYZE")?;
        for sql in ["DELETE FROM events WHERE seq>=? AND seq<? AND +session_id=? AND kind!='purged'",
            "UPDATE events SET kind='purged',data=? WHERE seq=? AND +session_id=? AND kind!='purged'"] {
            let plan: Vec<String> = db.0.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?
                .query_map(params![1, 2, "a"], |r| r.get(3))?.collect::<rusqlite::Result<_>>()?;
            assert!(plan.iter().any(|s| s.contains("INTEGER PRIMARY KEY")), "{sql}: {plan:?}");
            assert!(!plan.iter().any(|s| s.contains("session_states")), "{sql}: {plan:?}");
        }
        db.state("a", "exited", json!({}))?;
        let purged = db.purge_history(&["a".to_owned()])?;
        assert_eq!(purged["purgedRanges"], 2000);
        Ok(())
    }

    /// Rolling trim (1.4.1) on the worst shape: a live session's output
    /// interleaved row by row with another one (one `purged` range per row),
    /// 40,000 rows of each. The trim runs on the archive writer, which gives a
    /// busy write 2 s, so it must stay far below that. A session that is not
    /// interleaved keeps ONE marker across trims.
    #[test]
    fn rolling_trim_of_40000_interleaved_rows_is_bounded_and_bridged() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = Store::open(&dir.path().join("db"))?;
        for id in ["a", "b", "c"] { db.insert(&json!({"id":id,"title":id,"kind":"fixture","status":"running","rows":24,"cols":80}))?; }
        let row = |n: u64| json!({"method":"jauria/terminalFrames","params":{"generation":"g","frames":[{"index":n,"kind":"output","data":"QUJDREVGR0g="}]}});
        {
            let tx = db.0.transaction()?;
            for n in 1..=40_000u64 {
                for id in ["a", "b"] { tx.execute("INSERT INTO events(session_id,kind,data) VALUES(?,'provider',?)", params![id, row(n).to_string()])?; }
            }
            tx.commit()?;
        }
        let (rows_before, _, bytes_before, _, _) = db.usage()?;
        let started = std::time::Instant::now();
        let Trim { rows, bytes, through, .. } = db.trim_session_output("a", 10_000, 0)?;
        let elapsed = started.elapsed();
        eprintln!("rolling trim of 10,000 of 40,000 interleaved rows: {elapsed:?}");
        // The bound guards against the quadratic plan (every range walking the
        // session's index: 10,000 x 40,000 row visits, tens of seconds), not
        // against machine noise. A debug build under the parallel suite took up
        // to 1.04 s once; the trim alone takes a fraction of that. 1 s in
        // release, 5 s in debug: either is far below the quadratic case.
        let bound = std::time::Duration::from_secs(if cfg!(debug_assertions) { 5 } else { 1 });
        assert!(elapsed < bound, "{elapsed:?} (bound {bound:?})");
        assert_eq!((rows, through), (10_000, 10_000));
        let (rows_after, _, bytes_after, _, _) = db.usage()?;
        assert_eq!((rows_before - rows_after, bytes_before - bytes_after), (10_000, bytes as i64), "the counted budget drops by what the trim reports");
        assert_eq!(db.saved_output_rows("a")?, 30_000);
        assert_eq!(db.saved_output_rows("b")?, 40_000, "never another session's rows");
        let markers: i64 = db.0.query_row("SELECT COUNT(*) FROM events WHERE session_id='a' AND kind='purged' AND json_extract(data,'$.reason')=?", [ROLLING_MARKER_REASON], |r| r.get(0))?;
        assert_eq!(markers, 10_000, "interleaved: one range per row, as an output-only purge");
        let first: String = db.0.query_row("SELECT data FROM events WHERE session_id='a' AND kind='provider' ORDER BY seq LIMIT 1", [], |r| r.get(0))?;
        assert_eq!(serde_json::from_str::<Value>(&first)?["params"]["frames"][0]["index"], 10_001);
        // Each marker says where the archive starts after its trim (Codex review r2).
        let retained: Vec<i64> = db.0.prepare("SELECT DISTINCT json_extract(data,'$.retainedFromFrame') FROM events WHERE session_id='a' AND kind='purged'")?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        assert_eq!(retained, [10_001]);
        // The byte target alone also bounds the trim.
        let Trim { rows, bytes, .. } = db.trim_session_output("a", 0, 1)?;
        assert_eq!(rows, 1); assert!(bytes > 0);
        // Not interleaved: successive trims fold into the same marker.
        for n in 1..=100u64 { db.provider_event("c", &row(n))?; }
        db.trim_session_output("c", 10, 0)?;
        db.trim_session_output("c", 10, 0)?;
        let ranges: Vec<String> = db.0.prepare("SELECT data FROM events WHERE session_id='c' AND kind='purged'")?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        assert_eq!(ranges.len(), 1, "{ranges:?}");
        let range: Value = serde_json::from_str(&ranges[0])?;
        assert_eq!(range["lastSeq"].as_i64().unwrap() - range["firstSeq"].as_i64().unwrap(), 19);
        assert_eq!(range["retainedFromFrame"], 21, "the folded marker carries the newest trim's start");
        assert_eq!(db.saved_output_rows("c")?, 80);
        // Nothing to trim is a no-op.
        assert_eq!(db.trim_session_output("missing", 5, 5)?, Trim::default());
        Ok(())
    }

    fn rolling(first: i64, last: i64) -> String { rolling_marker(first, last, Some(first as u64)) }

    /// Codex review 1a: markers are bounded. A trim that would take the session
    /// past ROLLING_MARKER_CAP changes nothing and says so.
    #[test]
    fn rolling_trim_refuses_past_the_marker_cap() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = Store::open(&dir.path().join("db"))?;
        for id in ["a", "b"] { db.insert(&json!({"id":id,"title":id,"kind":"fixture","status":"running","rows":24,"cols":80}))?; }
        {
            let tx = db.0.transaction()?;
            for n in 0..ROLLING_MARKER_CAP - 2 {
                tx.execute("INSERT INTO events(session_id,kind,data) VALUES('a','purged',?)", [rolling(n * 2 + 1, n * 2 + 1)])?;
                tx.execute("INSERT INTO events(session_id,kind,data) VALUES('b','output','QQ==')", [])?;
            }
            for _ in 0..5 { tx.execute("INSERT INTO events(session_id,kind,data) VALUES('a','provider','{}')", [])?; tx.execute("INSERT INTO events(session_id,kind,data) VALUES('b','output','QQ==')", [])?; }
            tx.commit()?;
        }
        let before = db.saved_output_rows("a")?;
        // The cap's COUNT runs inside the write transaction: measure it near the cap.
        let started = std::time::Instant::now();
        assert_eq!(db.trim_session_output("a", 3, 0)?, Trim { capped: true, ..Trim::default() }, "3 more interleaved markers would pass the cap");
        eprintln!("refused trim with {} markers (COUNT inside the transaction): {:?}", ROLLING_MARKER_CAP - 2, started.elapsed());
        assert_eq!(db.saved_output_rows("a")?, before, "nothing removed");
        assert!(!db.trim_session_output("a", 2, 0)?.capped, "2 more still fit");
        Ok(())
    }

    /// Codex review 1b: `session_events` returns a run of rolling markers as
    /// one synthetic marker (the 1.4.1 window's reconnect reads few pages);
    /// `events`, what 1.4.0 replays and validates, keeps every real row.
    #[test]
    fn session_events_collapse_100000_interleaved_rolling_markers() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = Store::open(&dir.path().join("db"))?;
        for id in ["a", "b"] { db.insert(&json!({"id":id,"title":id,"kind":"fixture","status":"running","rows":24,"cols":80}))?; }
        let frames = |n: u64| json!({"method":"jauria/terminalFrames","params":{"generation":"g","frames":[{"index":n,"kind":"output","data":"QQ=="}]}}).to_string();
        {
            let tx = db.0.transaction()?;
            for _ in 0..100_000 {
                let seq: i64 = tx.query_row("SELECT COALESCE(MAX(seq),0)+1 FROM events", [], |r| r.get(0))?;
                tx.execute("INSERT INTO events(session_id,kind,data) VALUES('a','purged',?)", [rolling(seq, seq)])?;
                tx.execute("INSERT INTO events(session_id,kind,data) VALUES('b','output','QQ==')", [])?;
            }
            for n in 1..=10 { tx.execute("INSERT INTO events(session_id,kind,data) VALUES('a','provider',?)", [frames(100 + n)])?; }
            tx.execute("INSERT INTO events(session_id,kind,data) VALUES('a','purged','{\"firstSeq\":9,\"lastSeq\":9,\"reason\":\"explicit_history_purge\"}')", [])?;
            tx.commit()?;
        }
        let started = std::time::Instant::now();
        let (mut after, mut pages, mut seen) = (0i64, 0, Vec::new());
        loop {
            let page = db.session_events("a", after, 128)?;
            pages += 1;
            for e in page["events"].as_array().unwrap() { seen.push(e.clone()); after = e["seq"].as_i64().unwrap(); }
            if page["hasMore"] == false { break; }
            assert!(pages < 100, "runaway paging");
        }
        let elapsed = started.elapsed();
        eprintln!("session_events over 100,000 interleaved rolling markers: {pages} pages, {elapsed:?}");
        assert!(pages <= 2, "{pages}");
        // The two `state` rows of the inserts come first (seqs 1 and 2).
        let seen: Vec<Value> = seen.into_iter().filter(|e| e["kind"] != "state").collect();
        assert_eq!(seen.len(), 12, "one synthetic marker, ten provider rows, the explicit marker: {:?}", seen.iter().map(|e| (e["seq"].clone(), e["kind"].clone())).collect::<Vec<_>>());
        let synthetic: Value = serde_json::from_str(seen[0]["data"].as_str().unwrap())?;
        assert_eq!(synthetic["reason"], ROLLING_MARKER_REASON);
        assert_eq!(synthetic["firstSeq"], 3);
        assert_eq!(synthetic["lastSeq"], seen[0]["seq"]);
        assert_eq!(seen[0]["seq"], 200_001, "the seq of the last real marker");
        assert_eq!(synthetic["retainedFromFrame"], 200_001, "the retained start of the run's LAST marker");
        assert!(seen[1..11].iter().all(|e| e["kind"] == "provider"));
        assert_eq!(seen[11]["kind"], "purged");
        assert!(seen[11]["data"].as_str().unwrap().contains("explicit_history_purge"), "another reason is never folded in");
        // A page that starts inside the run continues it from there.
        let page = db.session_events("a", 5_001, 128)?;
        let first: Value = serde_json::from_str(page["events"][0]["data"].as_str().unwrap())?;
        assert_eq!((first["firstSeq"].as_i64(), page["events"][0]["seq"].as_i64()), (Some(5_003), Some(200_001)));
        // The global cursor still returns the real rows.
        let real: i64 = db.0.query_row("SELECT COUNT(*) FROM events WHERE session_id='a' AND kind='purged'", [], |r| r.get(0))?;
        assert_eq!(real, 100_001);
        assert_eq!(db.events(0, 256)?["events"].as_array().unwrap().len(), 256);
        // Recovery reads the trim from the archive.
        assert_eq!(db.rolling_archive("a")?, Some((Some(101), 110)));
        assert_eq!(db.rolling_archive("b")?, None);
        Ok(())
    }

    /// Saved output bytes of `id` after `after`, and the size of the row at `after`.
    fn tail_bytes(db: &Store, id: &str, after: i64) -> Result<(i64, i64)> {
        Ok(db.0.query_row("SELECT COALESCE(SUM(CASE WHEN seq>?2 THEN length(CAST(data AS BLOB)) END),0),COALESCE(SUM(CASE WHEN seq=?2 THEN length(CAST(data AS BLOB)) END),0)
            FROM events WHERE session_id=?1 AND kind IN ('output','provider')", params![id, after], |r| Ok((r.get(0)?, r.get(1)?)))?)
    }

    #[test]
    fn session_tail_start_bounds_the_replayed_output_and_counts_what_it_skips() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = Store::open(&dir.path().join("db"))?;
        for id in ["a", "b", "empty"] { db.insert(&json!({"id":id,"title":id,"kind":"fixture","status":"running","rows":24,"cols":80}))?; }
        // Legacy `output` and native `provider` rows interleaved with another session, plus a resize.
        let frame = |n: u64| json!({"method":"jauria/terminalFrames","params":{"generation":"g","frames":[{"index":n,"kind":"output","data":"QUJD".repeat(200)}]}});
        for n in 1..=60u64 {
            if n % 3 == 0 { db.output("a", &"QQ==".repeat(100))?; } else { db.provider_event("a", &frame(n))?; }
            db.output("b", "QQ==")?;
            if n == 30 { db.resize("a", 30, 100)?; }
        }
        let total: i64 = db.0.query_row("SELECT SUM(length(CAST(data AS BLOB))) FROM events WHERE session_id='a' AND kind IN ('output','provider')", [], |r| r.get(0))?;
        // Everything fits: replay from the start, as today.
        assert_eq!(db.session_tail_start("a", total)?, json!({"after":0,"skippedFrames":0,"skippedBytes":0,"totalBytes":total}));
        for max in [total - 1, total / 2, 2_000, 900] {
            let tail = db.session_tail_start("a", max)?;
            let after = tail["after"].as_i64().unwrap();
            let (kept, at) = tail_bytes(&db, "a", after)?;
            assert!(after > 0 && at > 0, "the cursor is a saved output row of the session: {tail}");
            assert!(kept <= max && kept + at > max, "largest tail within {max}: kept {kept}, next {at}");
            assert_eq!(tail["skippedBytes"].as_i64().unwrap(), total - kept);
            let skipped: i64 = db.0.query_row("SELECT COUNT(*) FROM events WHERE session_id='a' AND kind IN ('output','provider') AND seq<=?", [after], |r| r.get(0))?;
            assert_eq!(tail["skippedFrames"].as_i64().unwrap(), skipped);
            assert_eq!(tail["totalBytes"], total);
            // A session_events cursor: the next page starts right after it, in this session only.
            let page = db.session_events("a", after, 256)?;
            assert!(page["events"].as_array().unwrap().iter().all(|e| e["seq"].as_i64().unwrap() > after && e["sessionId"] == "a"));
        }
        // Empty and unknown sessions.
        assert_eq!(db.session_tail_start("empty", 1)?, json!({"after":0,"skippedFrames":0,"skippedBytes":0,"totalBytes":0}));
        assert!(db.session_tail_start("missing", 1).unwrap_err().to_string().contains("Unknown session"));
        Ok(())
    }

    /// After a rolling trim (and an explicit purge) only the retained rows count;
    /// the cursor never lands inside a run of markers, and a replay from it reads
    /// the retained rows after it.
    #[test]
    fn session_tail_start_counts_only_what_a_rolling_trim_or_purge_retained() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = Store::open(&dir.path().join("db"))?;
        for id in ["a", "b", "p"] { db.insert(&json!({"id":id,"title":id,"kind":"fixture","status":"running","rows":24,"cols":80}))?; }
        let frame = |n: u64| json!({"method":"jauria/terminalFrames","params":{"generation":"g","frames":[{"index":n,"kind":"output","data":"QUJD".repeat(100)}]}});
        for n in 1..=100u64 { db.provider_event("a", &frame(n))?; db.output("b", "QQ==")?; }
        let Trim { rows, .. } = db.trim_session_output("a", 40, 0)?;
        assert_eq!(rows, 40);
        let retained: i64 = db.0.query_row("SELECT SUM(length(CAST(data AS BLOB))) FROM events WHERE session_id='a' AND kind='provider'", [], |r| r.get(0))?;
        let all = db.session_tail_start("a", retained)?;
        assert_eq!((all["after"].as_i64(), all["totalBytes"].as_i64()), (Some(0), Some(retained)), "the trimmed rows weigh nothing");
        // Half the retained output: the cursor is a retained provider row, after the markers.
        let tail = db.session_tail_start("a", retained / 2)?;
        let after = tail["after"].as_i64().unwrap();
        let kind: String = db.0.query_row("SELECT kind FROM events WHERE seq=?", [after], |r| r.get(0))?;
        assert_eq!(kind, "provider");
        let last_marker: i64 = db.0.query_row("SELECT MAX(seq) FROM events WHERE session_id='a' AND kind='purged'", [], |r| r.get(0))?;
        assert!(after > last_marker);
        let kept: i64 = db.0.query_row("SELECT COUNT(*) FROM events WHERE session_id='a' AND kind='provider' AND seq>?", [after], |r| r.get(0))?;
        assert!(kept >= 29, "{kept}");
        assert_eq!(tail["skippedFrames"].as_i64().unwrap() + kept, 60, "skipped + kept retained rows");
        let (events, _) = {
            let mut out = Vec::new(); let mut cursor = after;
            loop { let page = db.session_events("a", cursor, 256)?; for e in page["events"].as_array().unwrap() { cursor = e["seq"].as_i64().unwrap(); out.push(e.clone()); } if page["hasMore"] == false { break (out, cursor); } }
        };
        assert_eq!(events.iter().filter(|e| e["kind"] == "provider").count() as i64, kept);
        assert!(events.iter().all(|e| e["kind"] != "purged"));
        // Explicit purge of a final session: nothing left to weigh.
        for n in 1..=5u64 { db.provider_event("p", &frame(n))?; }
        db.state("p", "exited", json!({}))?;
        db.purge_history(&["p".to_owned()])?;
        assert_eq!(db.session_tail_start("p", 1)?, json!({"after":0,"skippedFrames":0,"skippedBytes":0,"totalBytes":0}));
        Ok(())
    }

    /// The case of the diagnosis (26 MiB in one session): totals are summed in
    /// SQLite and only the kept tail is walked. Measured on demand, like the
    /// other worst cases, so it never competes with the timed tests:
    /// `cargo test --release --bin aw-runner session_tail_start_of_a_26_mib -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn session_tail_start_of_a_26_mib_session_is_fast() -> Result<()> {
        tail_of_a_large_session(4_000, 26 * 1024 * 1024)
    }

    /// The same path on 2.6 MiB, in every run: the tail is a fraction of it.
    #[test]
    fn session_tail_start_of_a_large_session_skips_most_of_it() -> Result<()> {
        tail_of_a_large_session(400, 26 * 1024 * 1024 / 10)
    }

    fn tail_of_a_large_session(rows: usize, at_least: i64) -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = Store::open(&dir.path().join("db"))?;
        for id in ["big", "other"] { db.insert(&json!({"id":id,"title":id,"kind":"fixture","status":"running","rows":24,"cols":80}))?; }
        db.set_test_limits(1 << 40, 1 << 40, 1)?;
        let row = json!({"method":"jauria/terminalFrames","params":{"generation":"g","frames":[{"index":1,"kind":"output","data":"QUJD".repeat(1700)}]}}).to_string();
        {
            let tx = db.0.transaction()?;
            for _ in 0..rows {
                tx.execute("INSERT INTO events(session_id,kind,data) VALUES('big','provider',?)", [&row])?;
                tx.execute("INSERT INTO events(session_id,kind,data) VALUES('other','output','QQ==')", [])?;
            }
            tx.commit()?;
        }
        let started = std::time::Instant::now();
        let tail = db.session_tail_start("big", 256 * 1024)?;
        let elapsed = started.elapsed();
        eprintln!("session_tail_start over {} bytes: {elapsed:?} {tail}", tail["totalBytes"]);
        let total = tail["totalBytes"].as_i64().unwrap();
        assert!(total > at_least, "{total}");
        assert!(tail["skippedBytes"].as_i64().unwrap() >= total - 256 * 1024);
        assert!(elapsed < std::time::Duration::from_secs(2), "{elapsed:?}");
        Ok(())
    }

    #[test]
    fn history_usage_counts_what_a_purge_would_free_per_session() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = Store::open(&dir.path().join("db"))?;
        for id in ["old", "native", "quiet"] { db.insert(&json!({"id":id,"title":id,"kind":"fixture","status":"running","rows":24,"cols":80}))?; }
        for _ in 0..5 { db.output("old", "QUJD")?; }
        let batch = json!({"method":"jauria/terminalFrames","params":{"generation":"g","frames":[{"index":1,"kind":"output","data":"QQ=="}]}});
        db.provider_event("native", &batch)?;
        db.resize("old", 30, 100)?;
        db.state("quiet", "exited", json!({"exitCode":0}))?;
        let usage = db.history_usage()?;
        let mut rows: Vec<(String, i64, i64)> = usage["sessions"].as_array().unwrap().iter()
            .map(|s| (s["id"].as_str().unwrap().to_owned(), s["rows"].as_i64().unwrap(), s["bytes"].as_i64().unwrap())).collect();
        rows.sort();
        assert_eq!(rows, [("native".to_owned(), 1, batch.to_string().len() as i64), ("old".to_owned(), 5, 20)]);
        let total: i64 = rows.iter().map(|r| r.2).sum();
        assert_eq!(db.retention()?["outputEncodedBytes"], total, "same bytes the quota counts");
        Ok(())
    }

    #[test]
    fn session_events_pages_one_session_in_global_order_with_every_format() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = Store::open(&dir.path().join("db"))?;
        for id in ["old", "native", "other"] { db.insert(&json!({"id":id,"title":id,"kind":"fixture","status":"running","rows":24,"cols":80}))?; }
        let frames = |from: u64| json!({"method":"jauria/terminalFrames","params":{"generation":"g","frames":[{"index":from,"kind":"output","data":"QQ=="}]}});
        for i in 0..300u64 {
            db.output("old", "QUJD")?;
            db.provider_event("native", &frames(i + 1))?;
            db.output("other", "Tk8=")?;
            if i % 100 == 0 { db.resize("old", 30, 100)?; }
        }
        db.provider_event("native", &json!({"method":"turn/completed","params":{}}))?;
        db.state("old", "exited", json!({"exitCode":0}))?;
        let everything = db.events(0, PAGE_ROWS)?;
        assert_eq!(everything["hasMore"], true);
        for (id, limit) in [("old", 64), ("native", 256), ("native", 1000), ("other", 1)] {
            let (events, pages) = all_session_events(&db, id, limit)?;
            assert!(events.iter().all(|e| e["sessionId"] == id));
            let mut expected = Vec::new(); let mut cursor = 0;
            loop { let page = db.events(cursor, PAGE_ROWS)?; for e in page["events"].as_array().unwrap() { if e["sessionId"] == id { expected.push(e.clone()); } } cursor = page["lastSeq"].as_i64().unwrap(); if page["hasMore"] == false { break; } }
            assert_eq!(events, expected, "{id}");
            let per_page = limit.min(PAGE_ROWS);
            assert!(pages >= expected.len().div_ceil(per_page) && pages <= expected.len().div_ceil(per_page) + 1, "{id} {limit}: {pages}");
        }
        let (old, _) = all_session_events(&db, "old", 64)?;
        assert!(old.iter().any(|e| e["kind"] == "output") && old.iter().any(|e| e["kind"] == "resize") && old.iter().any(|e| e["kind"] == "state"));
        let (native, _) = all_session_events(&db, "native", 256)?;
        assert!(native.iter().filter(|e| e["kind"] == "provider").count() == 301);
        let middle = old[100]["seq"].as_i64().unwrap();
        assert_eq!(db.session_events("old", middle, 1)?["events"][0], old[101]);
        let last = db.last_seq()?;
        assert_eq!(db.session_events("old", last, 64)?, json!({"events":[],"lastSeq":last,"hasMore":false}));
        assert!(db.session_events("missing", 0, 64).is_err());
        assert!(db.session_events("old", -1, 64).is_err());
        assert!(db.session_events("old", 0, 0).is_err());
        db.state("native", "exited", json!({}))?;
        db.purge_history(&["native".to_owned()])?;
        let (purged, _) = all_session_events(&db, "native", 64)?;
        assert!(purged.iter().any(|e| e["kind"] == "purged"));
        assert!(purged.iter().all(|e| e["kind"] != "provider"));
        // Every branch seeks its own rows on the per-session index; nothing scans the table.
        let mut plan = db.0.prepare(&format!("EXPLAIN QUERY PLAN {}", session_events_sql(2)))?;
        let steps: Vec<String> = plan.query_map(params!["old", 0, 65, "output", "state"], |r| r.get(3))?.collect::<rusqlite::Result<_>>()?;
        assert_eq!(steps.iter().filter(|s| s.contains("SEARCH events USING INDEX session_states (session_id=? AND kind=? AND seq>?)")).count(), 2, "{steps:?}");
        assert!(!steps.iter().any(|s| s.contains("SCAN events")), "{steps:?}");
        let kinds: Vec<String> = db.0.prepare(SESSION_KINDS_SQL)?.query_map(["old"], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        assert_eq!(kinds, ["output", "resize", "state"]);
        let kinds_plan: Vec<String> = db.0.prepare(&format!("EXPLAIN QUERY PLAN {SESSION_KINDS_SQL}"))?.query_map(["old"], |r| r.get(3))?.collect::<rusqlite::Result<_>>()?;
        assert!(!kinds_plan.iter().any(|s| s.contains("SCAN events")), "{kinds_plan:?}");
        Ok(())
    }
}
