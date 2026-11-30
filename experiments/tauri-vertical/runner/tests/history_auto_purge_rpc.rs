//! Automatic retention (1.4.1) through the real runner binary: the pass at
//! opening, the worker woken by a session that ends, and the preference.
//! Disposable data dir, socket, token and HOME under /tmp; synthetic sessions
//! and the PTY fixture only. Never the real profile or the live runner.
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::{fs, io::{BufRead, BufReader, Write}, os::unix::{fs::PermissionsExt, net::UnixStream}, path::PathBuf,
    process::{Child, Command, Stdio}, thread, time::{Duration, Instant}};

const WAIT: Duration = Duration::from_secs(20);
/// Effective output row quota of a real profile: 200,000 minus the 4,096 lifecycle reserve.
const OUTPUT_ROWS: i64 = 195_904;
/// Launch to first successful `status`, debug build included: the window's limit
/// is 4 s from launch and it first spends up to 400 ms probing an old socket.
const OPEN_BOUND: Duration = Duration::from_millis(3000);

struct Instance { root: tempfile::TempDir, child: Option<Child> }

impl Instance {
    fn new() -> Self {
        let root = tempfile::Builder::new().prefix("awap-").tempdir_in("/tmp").unwrap();
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o700)).unwrap();
        fs::create_dir_all(root.path().join("home")).unwrap();
        let mut instance = Self { root, child: None };
        instance.launch();
        instance
    }
    fn path(&self, name: &str) -> PathBuf { self.root.path().join(name) }
    fn launch(&mut self) {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_aw-runner"));
        cmd.arg("--data-dir").arg(self.path("data")).arg("--socket").arg(self.path("sock")).arg("--token-file").arg(self.path("token"));
        cmd.env("HOME", self.path("home")).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::inherit());
        self.child = Some(cmd.spawn().unwrap());
        let end = Instant::now() + Duration::from_secs(600);
        while self.try_rpc("status", json!({})).is_none() {
            assert!(Instant::now() < end, "runner did not become ready");
            assert!(self.child.as_mut().unwrap().try_wait().unwrap().is_none(), "runner exited at startup");
            thread::sleep(Duration::from_millis(10));
        }
    }
    fn stop(&mut self) {
        let Some(mut child) = self.child.take() else { return };
        let _ = self.try_rpc("shutdown", json!({}));
        let end = Instant::now() + Duration::from_secs(10);
        while child.try_wait().ok().flatten().is_none() && Instant::now() < end { thread::sleep(Duration::from_millis(10)); }
        if child.try_wait().ok().flatten().is_none() { let _ = child.kill(); }
        let _ = child.wait();
    }
    /// The token is read per request and never printed.
    fn try_rpc(&self, op: &str, args: Value) -> Option<Value> {
        let token = fs::read_to_string(self.path("token")).ok()?;
        let mut stream = UnixStream::connect(self.path("sock")).ok()?;
        stream.set_read_timeout(Some(Duration::from_secs(10))).ok()?;
        serde_json::to_writer(&mut stream, &json!({"version":1,"token":token,"op":op,"args":args})).ok()?;
        stream.write_all(b"\n").ok()?;
        let mut line = String::new();
        BufReader::new(stream).read_line(&mut line).ok()?;
        serde_json::from_str(&line).ok()
    }
    fn rpc(&self, op: &str, args: Value) -> Value {
        let response = self.try_rpc(op, args).unwrap_or_else(|| panic!("RPC {op}: transport failure"));
        assert_eq!(response["ok"], true, "RPC {op}: {}", response["error"]);
        response["result"].clone()
    }
    fn retention(&self) -> Value { self.rpc("status", json!({}))["retention"].clone() }
    fn db(&self) -> Connection {
        let db = Connection::open(self.path("data/runner.sqlite")).unwrap();
        db.busy_timeout(Duration::from_secs(5)).unwrap();
        db
    }
    fn wait_for(&self, what: &str, mut done: impl FnMut(&Self) -> bool) {
        let end = Instant::now() + WAIT;
        while !done(self) {
            assert!(Instant::now() < end, "timed out waiting for {what}: {}", self.retention());
            thread::sleep(Duration::from_millis(50));
        }
    }
}
impl Drop for Instance { fn drop(&mut self) { self.stop(); } }

/// A synthetic final session with `rows` saved output rows, written the way a
/// 1.4.0 runner left the owner's profile. Over-quota rows need the limit lifted
/// while inserting; it is restored after.
fn seed(db: &Connection, id: &str, status: &str, rows: usize) {
    db.execute("INSERT INTO sessions(id,title,kind,status,pid,rows,cols) VALUES(?,?,'terminal',?,NULL,24,80)", params![id, id, status]).unwrap();
    db.execute("INSERT INTO events(session_id,kind,data) VALUES(?,'state',?)", params![id, json!({"status":status,"detail":{}}).to_string()]).unwrap();
    let mut insert = db.prepare("INSERT INTO events(session_id,kind,data) VALUES(?,'output','QUJDREVGR0g=')").unwrap();
    for _ in 0..rows { insert.execute([id]).unwrap(); }
}
fn overfill(db: &mut Connection, sessions: &[(&str, &str, usize)]) {
    let tx = db.transaction().unwrap();
    tx.execute("UPDATE storage_meta SET max_event_rows=1000000", []).unwrap();
    for (id, status, rows) in sessions { seed(&tx, id, status, *rows); }
    tx.execute("UPDATE storage_meta SET max_event_rows=200000,output_rejected=1", []).unwrap();
    tx.commit().unwrap();
}
fn output_rows(db: &Connection, id: &str) -> i64 {
    db.query_row("SELECT COUNT(*) FROM events WHERE session_id=? AND kind IN ('output','provider')", [id], |r| r.get(0)).unwrap()
}

#[test]
fn auto_purge_at_open_recovers_an_over_quota_profile_and_new_output_is_saved_again() {
    let mut app = Instance::new();
    app.stop();
    // The owner's case: one old `failed` session with 188,880 rows, the rest recent.
    overfill(&mut app.db(), &[("old-failed", "failed", 188_880), ("recent", "exited", 7_000), ("open", "running", 100)]);
    let before: i64 = app.db().query_row("SELECT event_rows FROM storage_meta", [], |r| r.get(0)).unwrap();
    assert!(before > OUTPUT_ROWS, "fixture is over the quota: {before}");
    let started = Instant::now();
    app.launch();
    let opened = started.elapsed();
    // 188,880 rows are over OPEN_INLINE_MAX_ROWS: the opening leaves the victim to
    // the worker, which starts with the socket and recovers the capacity.
    app.wait_for("worker purge after opening", |app| !app.retention()["automaticPurgeLast"].is_null());
    let recovered = started.elapsed();
    let retention = app.retention();
    assert_eq!(retention["automaticPurge"], true);
    assert!(retention["eventRows"].as_i64().unwrap() * 5 < OUTPUT_ROWS * 3, "below 60 %: {retention}");
    assert_eq!(retention["outputRejected"], false);
    assert_eq!(retention["atCapacity"], false);
    assert_eq!(retention["automaticPurgeLast"]["sessions"], 1, "the oldest final session was enough");
    assert_eq!(retention["automaticPurgeLast"]["revision"], 1);
    assert_eq!(output_rows(&app.db(), "old-failed"), 0);
    assert_eq!(output_rows(&app.db(), "recent"), 7_000, "newer final output kept");
    // `open` had no PID: reconciled to needs_attention (uncertain), never a candidate.
    let open = app.rpc("status", json!({}))["sessions"].as_array().unwrap().iter().find(|s| s["id"] == "open").unwrap().clone();
    assert_eq!(open["status"], "needs_attention");
    assert_eq!(output_rows(&app.db(), "open"), 100);
    eprintln!("Perfil de 188.880 filas: responde en {opened:?}, capacidad recuperada en {recovered:?}");
    // The window gives up 4 s after launching the runner (connect_runner). One victim
    // as large as the whole row quota is the worst the opening pass can start.
    assert!(opened < OPEN_BOUND, "opening took {opened:?}, bound {OPEN_BOUND:?}");
    // A new session saves output again.
    app.rpc("start", json!({"id":"fresh","title":"fresh","kind":"fixture","rows":24,"cols":80}));
    app.rpc("input", json!({"id":"fresh","data":"ping\n"}));
    app.wait_for("new output archived", |app| output_rows(&app.db(), "fresh") > 0);
    let session = app.rpc("status", json!({}))["sessions"].as_array().unwrap().iter().find(|s| s["id"] == "fresh").unwrap().clone();
    assert_eq!(session["terminalStream"]["history"]["state"], "recording", "{}", session["terminalStream"]);
    assert_eq!(app.rpc("stop", json!({"id":"fresh"}))["status"], "stopped");
}

/// Worst cases of one opening victim, measured on demand (they write ~130 MB):
/// `cargo test --test history_auto_purge_rpc -- --ignored --nocapture`.
#[test]
#[ignore]
fn measure_opening_with_one_victim_as_large_as_each_quota() {
    for (label, rows, data) in [("filas", 195_000usize, "QUJDREVGR0g=".to_owned()), ("bytes", 1_560usize, "Q".repeat(85_000))] {
        let mut app = Instance::new();
        app.stop();
        {
            let mut db = app.db();
            let tx = db.transaction().unwrap();
            tx.execute("UPDATE storage_meta SET max_event_rows=1000000,max_output_encoded_bytes=1000000000", []).unwrap();
            seed(&tx, "huge", "failed", 0);
            let mut insert = tx.prepare("INSERT INTO events(session_id,kind,data) VALUES('huge','output',?)").unwrap();
            for _ in 0..rows { insert.execute([&data]).unwrap(); }
            drop(insert);
            tx.execute("UPDATE storage_meta SET max_event_rows=200000,max_output_encoded_bytes=134217728", []).unwrap();
            tx.commit().unwrap();
        }
        let started = Instant::now();
        app.launch();
        let opened = started.elapsed();
        app.wait_for("victim purged", |app| output_rows(&app.db(), "huge") == 0);
        eprintln!("Víctima del tamaño de la cuota de {label}: responde en {opened:?}, recuperada en {:?}", started.elapsed());
        assert!(opened < OPEN_BOUND, "{label}: {opened:?}");
    }
}

/// Worst case of runs: the victim's rows alternate one by one with another
/// (uncertain, never a candidate) session, so every row is its own purged range.
/// `cargo test --test history_auto_purge_rpc measure_opening_with_interleaved -- --ignored --nocapture`.
#[test]
#[ignore]
fn measure_opening_with_interleaved_victims() {
    for rows in [188_000usize, 40_000] {
        let mut app = Instance::new();
        app.stop();
        interleave(&mut app.db(), rows);
        let started = Instant::now();
        app.launch();
        let opened = started.elapsed();
        let inline = output_rows(&app.db(), "victim") == 0;
        app.wait_for("victim purged", |app| output_rows(&app.db(), "victim") == 0);
        eprintln!("Víctima intercalada de {rows} filas: responde en {opened:?} (purgada al abrir: {inline}), recuperada en {:?}", started.elapsed());
        assert!(opened < OPEN_BOUND, "{rows}: {opened:?}");
    }
}

/// The largest victim the opening purges in line (OPEN_INLINE_MAX_ROWS = 40,000),
/// in its worst shape (one purged range per row), answers within the bound.
#[test]
fn opening_purges_an_interleaved_victim_of_the_inline_limit_within_the_bound() {
    let mut app = Instance::new();
    app.stop();
    interleave(&mut app.db(), 40_000);
    let started = Instant::now();
    app.launch();
    let opened = started.elapsed();
    assert_eq!(output_rows(&app.db(), "victim"), 0, "purged in line, before serving");
    assert_eq!(app.retention()["automaticPurgeLast"]["sessions"], 1);
    eprintln!("Víctima intercalada de 40.000 filas purgada al abrir en {opened:?}");
    assert!(opened < OPEN_BOUND, "{opened:?}");
}

/// `rows` output rows of a failed `victim` interleaved one by one with as many of
/// an uncertain `other`, then the row quota restored above them (over quota).
fn interleave(db: &mut Connection, rows: usize) {
    let tx = db.transaction().unwrap();
    tx.execute("UPDATE storage_meta SET max_event_rows=1000000,max_output_encoded_bytes=1000000000", []).unwrap();
    seed(&tx, "victim", "failed", 0);
    seed(&tx, "other", "running", 0);
    {
        let mut insert = tx.prepare("INSERT INTO events(session_id,kind,data) VALUES(?,'output','QUJDREVGR0g=')").unwrap();
        for _ in 0..rows { insert.execute(["victim"]).unwrap(); insert.execute(["other"]).unwrap(); }
    }
    let used: i64 = tx.query_row("SELECT event_rows FROM storage_meta", [], |r| r.get(0)).unwrap();
    // Rows at about 99 % of the quota; bytes ample.
    tx.execute("UPDATE storage_meta SET max_event_rows=lifecycle_reserve_rows+?*100/99,max_output_encoded_bytes=134217728", [used]).unwrap();
    tx.commit().unwrap();
}

#[test]
fn ended_session_wakes_the_worker_which_purges_it_once_the_history_is_at_80_percent() {
    let app = Instance::new();
    app.rpc("start", json!({"id":"a","title":"a","kind":"fixture","rows":24,"cols":80}));
    app.rpc("input", json!({"id":"a","data":"ping\n"}));
    // More saved rows than a purge can add (AUTO_PURGE_ROW_COST = 2): the heartbeat adds one per second.
    app.wait_for("output archived", |app| output_rows(&app.db(), "a") > 3);
    // Shrink the quota so the current rows are at about 90 %, leaving room for the end.
    app.db().execute("UPDATE storage_meta SET max_event_rows=lifecycle_reserve_rows+(event_rows*10+8)/9", []).unwrap();
    assert!(app.retention()["automaticPurgeLast"].is_null());
    assert_eq!(app.rpc("stop", json!({"id":"a"}))["status"], "stopped");
    app.wait_for("automatic purge", |app| !app.retention()["automaticPurgeLast"].is_null());
    let retention = app.retention();
    assert_eq!(retention["automaticPurgeLast"]["sessions"], 1);
    assert_eq!(output_rows(&app.db(), "a"), 0);
    let session = app.rpc("status", json!({}))["sessions"].as_array().unwrap().iter().find(|s| s["id"] == "a").unwrap().clone();
    assert_eq!(session["terminalStream"]["history"]["reason"], "automatic_purge", "{}", session["terminalStream"]);
    let reason: String = app.db().query_row("SELECT json_extract(data,'$.reason') FROM events WHERE session_id='a' AND kind='purged' LIMIT 1", [], |r| r.get(0)).unwrap();
    assert_eq!(reason, "automatic_history_purge");
}

#[test]
fn preference_is_on_by_default_off_is_a_private_file_and_off_purges_nothing() {
    let mut app = Instance::new();
    let status = app.rpc("status", json!({}));
    assert_eq!(status["historyAutoPurgeVersion"], 1);
    assert_eq!(status["settings"]["historyAutoPurge"], true, "on by default");
    assert_eq!(status["retention"]["automaticPurge"], true);
    assert!(status["retention"]["automaticPurgeLast"].is_null());
    app.rpc("set_settings", json!({"maxConcurrentSessions":3}));
    let settings_file = fs::read(app.path("data/app-settings.json")).unwrap();
    assert_eq!(app.rpc("set_history_auto_purge", json!({"enabled":false}))["historyAutoPurge"], false);
    assert_eq!(app.try_rpc("set_history_auto_purge", json!({"enabled":"no"})).unwrap()["ok"], false);
    let marker = app.path("data/history-auto-purge-off");
    let meta = fs::symlink_metadata(&marker).unwrap();
    assert!(meta.is_file() && meta.permissions().mode() & 0o777 == 0o600 && meta.len() == 0);
    // app-settings.json stays the schema 2 with its three keys, byte for byte.
    assert_eq!(fs::read(app.path("data/app-settings.json")).unwrap(), settings_file);
    let saved: Value = serde_json::from_slice(&settings_file).unwrap();
    assert_eq!(saved, json!({"schemaVersion":2,"maxConcurrentSessions":3,"pulsoAutoAccess":true}));
    assert_eq!(app.retention()["automaticPurge"], false);
    assert_eq!(app.rpc("get_settings", json!({}))["historyAutoPurge"], false);
    // Off survives a restart and nothing is purged, not even over the quota.
    app.stop();
    overfill(&mut app.db(), &[("old", "failed", 196_000)]);
    app.launch();
    let retention = app.retention();
    assert_eq!(retention["automaticPurge"], false);
    assert_eq!(retention["outputRejected"], true, "the full diagnosis stays");
    assert!(retention["automaticPurgeLast"].is_null());
    assert_eq!(output_rows(&app.db(), "old"), 196_000);
    // Turning it on removes the file and wakes the worker at once.
    assert_eq!(app.rpc("set_history_auto_purge", json!({"enabled":true}))["historyAutoPurge"], true);
    assert!(!marker.exists());
    app.wait_for("purge after enabling", |app| !app.retention()["automaticPurgeLast"].is_null());
    assert_eq!(output_rows(&app.db(), "old"), 0);
    assert_eq!(app.retention()["outputRejected"], false);
}
