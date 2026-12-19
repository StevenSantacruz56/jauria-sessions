//! Automatic retention (1.4.1): the pass and its single worker. Signals and the
//! published summary are in auto_purge.rs.
//!
//! A pass runs when rows OR bytes reach 80 % of their effective quota (or output
//! was already rejected). It purges the saved output (`output`/`provider` rows)
//! of the oldest final sessions, one session per transaction, until rows AND
//! bytes are below 60 % or no candidate is left. Each victim goes through the
//! manual purge's path: the session mutation gate, the cache seal
//! (`ensure_purgeable`), a checkpoint of the observed native row, and a purge
//! that revalidates the persisted final status inside its transaction.
use super::*;

/// After a pass, pressure signals wait this long before the next one: a profile
/// whose candidates are still draining is not rescanned after every batch.
const REST: Duration = Duration::from_secs(2);
/// Time the pass at opening may spend before it starts another victim. The
/// window gives the runner 4 s from launch to its first `status`
/// (desktop/src-tauri/src/main.rs, connect_runner); a victim already started
/// cannot be interrupted. The rest goes to the worker at once.
pub(super) const OPEN_BUDGET: Duration = Duration::from_millis(1500);
/// Largest victim (saved rows) the opening purges in line; bigger ones go to
/// the worker right after the socket is served. Measured worst case, output
/// interleaved row by row with another session (one purged range per row):
/// 40,000 rows take 0.25 s in release and 0.54 s in debug, while 188,000 take
/// 2.9 s and 4.9 s, too close to or over the window's 4 s
/// (tests/history_auto_purge_rpc.rs, measure_opening_with_interleaved_victims).
/// 40,000 is also the native per-session archive cap.
pub(super) const OPEN_INLINE_MAX_ROWS: i64 = 40_000;
/// With live sessions, the most purged ranges one victim may have. The cost of
/// a purge grows with its ranges (one per run of the session's output that other
/// sessions' events interrupt); 40,000 single-row ranges measured 0.24 s in
/// release and 0.57 s in debug, well under the archive writer's 2 s busy retry.
/// Contiguous output is one range, whatever its size.
#[cfg(not(test))]
pub(super) const LIVE_MAX_RANGES: i64 = 40_000;
/// Unit tests exercise the same rule with a handful of ranges.
#[cfg(test)]
pub(super) const LIVE_MAX_RANGES: i64 = 10;

#[derive(Debug, Default)]
pub(super) struct Pass {
    pub sessions: u64,
    /// Real change of `storage_meta` (rows excluding purged markers, output bytes).
    pub rows: i64,
    pub bytes: i64,
    /// Still at or above the low watermark with no candidate left to try now.
    pub exhausted: bool,
    /// Opening only: candidates left for the worker (time budget or size).
    pub deferred: bool,
}

/// Test-only seams to interleave the pass with other operations deterministically.
#[cfg(test)]
#[derive(Default)]
pub(super) struct TestHooks {
    /// Called in the pass after the unlocked checks, just before taking `mutations`.
    pub before_victim_gate: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
    /// Called by `codex_resume` once it read the session as final, under `mutations`.
    pub resume_validated: Mutex<Option<Box<dyn Fn() -> Result<()> + Send + Sync>>>,
}

impl Runner {
    pub(super) fn auto_purge_pass(&self) -> Result<Pass> { self.auto_purge_pass_until(None) }

    fn auto_purge_pass_until(&self, deadline: Option<Instant>) -> Result<Pass> {
        let mut pass = Pass::default();
        if !self.settings.history_auto_purge() { return Ok(pass); }
        let candidates = {
            let db = self.db.lock().unwrap();
            if !db.history_pressure()? { return Ok(pass); }
            db.auto_purge_candidates()?
        };
        // Skipped because a batch or checkpoint was in flight: worth retrying soon.
        let mut draining = false;
        for id in candidates {
            if self.quitting.load(Ordering::Acquire) || !self.settings.history_auto_purge() { return Ok(pass); }
            if self.db.lock().unwrap().below_low_watermark()? { return Ok(pass); }
            if self.retention.failed(&id) { continue; }
            if deadline.is_some_and(|d| Instant::now() >= d) { pass.deferred = true; return Ok(pass); }
            // Opening: a victim too large to purge in time is the worker's, and so is
            // everything after it (the order stays oldest first).
            if deadline.is_some() && self.db.lock().unwrap().saved_output_rows(&id)? > OPEN_INLINE_MAX_ROWS { pass.deferred = true; return Ok(pass); }
            // While sessions are live, a victim whose purge would hold the store for
            // long (many interleaved ranges) waits: the archive writer of live
            // sessions gives up a busy write after 2 s. It is tried again when a
            // session ends (or at the backup check); younger victims go meanwhile.
            if deadline.is_none() && self.has_live_sessions() && self.too_many_ranges(&id)? {
                self.retention.mark_failed(&id); continue;
            }
            #[cfg(test)]
            if let Some(hook) = &*self.test_hooks.before_victim_gate.lock().unwrap() { hook(); }
            let _guard = self.mutations.lock().unwrap();
            // Rechecked under the gate: set_history_auto_purge(false) holds it while
            // it answers, so once it answered no victim can be purged.
            if self.quitting.load(Ordering::Acquire) || !self.settings.history_auto_purge() { return Ok(pass); }
            // Rechecked under the gate too: start, resume_native and start_codex take
            // it, so a session admitted after the unlocked check is live by now.
            if deadline.is_none() && self.has_live_sessions() && self.too_many_ranges(&id)? {
                self.retention.mark_failed(&id); continue;
            }
            // A batch or checkpoint in flight: never wait here, try the next one.
            // Its final checkpoint signals the worker again.
            if self.terminal_streams.ensure_purgeable(&id).is_err() { draining = true; continue; }
            let result = (|| -> Result<(Option<Value>, bool)> {
                let mut db = self.db.lock().unwrap();
                // The observed row is checkpointed inside the purge transaction.
                let observed = self.terminal_streams.session(&id);
                let purged = db.auto_purge_final_output(&id, observed.as_ref())?;
                Ok((purged, db.ensure_capacity().is_ok()))
            })();
            match result {
                Ok((Some(value), available)) => {
                    // Purging drops orchestration results and queued bodies: the
                    // window must refetch the tree instead of showing stale ones.
                    self.admissions.lock().unwrap().revision += 1;
                    self.terminal_streams.purged_with(&id, "automatic_purge");
                    if available { self.terminal_streams.retention_changed(); }
                    pass.sessions += 1;
                    pass.rows += value["netFreedEventRows"].as_i64().unwrap_or(0);
                    pass.bytes += value["netFreedOutputEncodedBytes"].as_i64().unwrap_or(0);
                }
                // No longer final or too little saved: revalidation skipped it.
                Ok((None, _)) => self.terminal_streams.cancel_purge(&id),
                Err(error) => {
                    // Rolled back with its checkpoint. Not retried until a session
                    // ends, the setting is turned on again or the backup check.
                    self.terminal_streams.cancel_purge(&id);
                    self.retention.mark_failed(&id);
                    eprintln!("Borrado automático del historial: no se pudo liberar una sesión: {error:#}");
                }
            }
        }
        pass.exhausted = !draining && !self.db.lock().unwrap().below_low_watermark()?;
        Ok(pass)
    }

    /// A native session of this generation not yet final, or a Codex worker
    /// that has not finished its work (`CodexJob::live`).
    fn has_live_sessions(&self) -> bool {
        self.terminal_streams.sessions().iter().any(|s| !s["status"].as_str().is_some_and(crate::storage::final_status))
            || self.codex_jobs.lock().unwrap().values().any(CodexJob::live)
    }

    /// A victim whose purge would hold the store too long while sessions are live.
    fn too_many_ranges(&self, id: &str) -> Result<bool> {
        Ok(self.db.lock().unwrap().purge_ranges(id)? > LIVE_MAX_RANGES)
    }

    /// `retention.automaticPurge` is the effective setting (Store does not know
    /// it); `automaticPurgeLast` is the summary of the last pass that freed space.
    pub(super) fn retention_into(&self, retention: &mut Value) {
        if !retention.is_object() { return; }
        retention["automaticPurge"] = json!(self.settings.history_auto_purge());
        retention["automaticPurgeLast"] = self.retention.summary();
    }

    /// Opening: after the persisted states were reconciled, before serving, and
    /// bounded by OPEN_BUDGET; what is left the worker continues as soon as it
    /// starts. The caller then primes the status cache, so a `status` answered
    /// while the worker holds the store still succeeds.
    pub(super) fn auto_purge_at_open(&self) {
        match self.auto_purge_pass_until(Some(Instant::now() + OPEN_BUDGET)) {
            Ok(pass) => {
                self.retention.record(pass.sessions, pass.rows, pass.bytes);
                if pass.deferred { self.retention.pressure(); }
            }
            Err(error) => eprintln!("Borrado automático del historial al abrir: {error:#}"),
        }
    }

    /// The single worker. Holds only a Weak runner between passes.
    pub(super) fn start_auto_purge_worker(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let wake = self.retention.clone();
        let worker = thread::Builder::new().name("history-retention".into()).spawn(move || {
            let mut exhausted = false;
            loop {
                let woken = wake.wait(crate::auto_purge::BACKUP_CHECK);
                if woken.stop { return; }
                // Without candidates, wait until some session ends, the setting changes
                // or the backup check (which also retries failed sessions).
                if woken.finished || woken.backup { exhausted = false; } else if exhausted { continue; }
                let Some(runner) = weak.upgrade() else { return };
                if woken.backup {
                    let db=runner.db.lock().unwrap();
                    let before=db.0.total_changes();
                    let _=crate::orchestration_store::messages::expire(&db.0);
                    if db.0.total_changes()!=before {runner.admissions.lock().unwrap().revision+=1;}
                }
                match runner.auto_purge_pass() {
                    Ok(pass) => { wake.record(pass.sessions, pass.rows, pass.bytes); exhausted = pass.exhausted; }
                    Err(error) => eprintln!("Borrado automático del historial: {error:#}"),
                }
                drop(runner);
                if wake.rest(REST) { return; }
            }
        });
        match worker {
            Ok(handle) => *self.retention_worker.lock().unwrap() = Some(handle),
            Err(error) => eprintln!("Borrado automático del historial no disponible: {error}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn fixture() -> Result<(tempfile::TempDir, Arc<Runner>)> {
        let tmp = tempfile::tempdir_in("/tmp")?;
        fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o700))?;
        let r = Arc::new(Runner::open(tmp.path().join("data"), tmp.path().join("sock"), tmp.path().join("token"))?);
        Ok((tmp, r))
    }
    /// An ended terminal-less session with `rows` saved output rows.
    fn ended(r: &Runner, id: &str, rows: usize) -> Result<()> {
        let mut db = r.db.lock().unwrap();
        db.insert(&json!({"id":id,"title":id,"kind":"fixture","status":"running","rows":24,"cols":80}))?;
        for _ in 0..rows { db.output(id, "QUJD")?; }
        db.state(id, "exited", json!({}))
    }
    fn saved(r: &Runner, id: &str) -> i64 {
        r.db.lock().unwrap().0.query_row("SELECT COUNT(*) FROM events WHERE session_id=? AND kind IN ('output','provider')", [id], |row| row.get(0)).unwrap()
    }
    fn states(r: &Runner, id: &str) -> i64 {
        r.db.lock().unwrap().0.query_row("SELECT COUNT(*) FROM events WHERE session_id=? AND kind='state'", [id], |row| row.get(0)).unwrap()
    }
    /// Current rows at about 90 % of the row quota.
    fn pressure(r: &Runner) -> Result<()> {
        let db = r.db.lock().unwrap();
        let rows = db.retention()?["eventRows"].as_i64().unwrap();
        db.set_test_limits(1024 * 1024 * 1024, rows * 10 / 9 + 2, 1)?;
        assert!(db.history_pressure()?);
        Ok(())
    }

    #[test]
    fn disabling_while_a_pass_waits_for_the_gate_purges_nothing() -> Result<()> {
        let (_tmp, r) = fixture()?;
        ended(&r, "old", 10)?;
        pressure(&r)?;
        let weak = Arc::downgrade(&r);
        // Between the pass's unlocked checks and its gate, the person switches it off.
        *r.test_hooks.before_victim_gate.lock().unwrap() = Some(Box::new(move || {
            let r = weak.upgrade().unwrap();
            let answer = r.request(json!({"version":1,"token":r.token,"op":"set_history_auto_purge","args":{"enabled":false}})).unwrap();
            assert_eq!(answer["historyAutoPurge"], false);
        }));
        let pass = r.auto_purge_pass()?;
        assert_eq!(pass.sessions, 0, "once set_history_auto_purge(false) answered, nothing is purged");
        assert_eq!(saved(&r, "old"), 10);
        assert!(!r.settings.history_auto_purge());
        *r.test_hooks.before_victim_gate.lock().unwrap() = None;
        r.settings.set_history_auto_purge(true)?;
        assert_eq!(r.auto_purge_pass()?.sessions, 1);
        assert_eq!(saved(&r, "old"), 0);
        Ok(())
    }

    #[test]
    fn codex_resume_read_as_final_keeps_its_output_until_it_relaunches() -> Result<()> {
        let (tmp, r) = fixture()?;
        let cwd = fs::canonicalize(tmp.path())?;
        {
            let mut db = r.db.lock().unwrap();
            db.insert_codex(&json!({"id":"cx","title":"cx","kind":"codex","cwd":cwd,"status":"running","rows":24,"cols":80}))?;
            crate::codex_store::bind_thread(&db.0, "cx", 1, "native-thread")?;
            let claim = crate::codex_store::start_turn(&db.0, &json!({"sessionId":"cx","commandId":"c","turnId":"t","attemptId":"a","generation":1,"prompt":"p"}))?;
            let mut end = claim["result"].clone(); end["status"] = json!("interrupted"); end["nativeTurnId"] = json!("native-turn");
            crate::codex_store::finish_turn(&db.0, &end)?;
            for n in 0..6 { db.provider_event("cx", &json!({"method":"item/completed","params":{"n":n}}))?; }
            db.state("cx", "exited", json!({}))?;
        }
        let before = saved(&r, "cx");
        assert!(before > crate::storage::AUTO_PURGE_ROW_COST);
        pressure(&r)?;
        let (at_gate, gate) = mpsc::channel::<()>();
        let at_gate = Mutex::new(at_gate);
        *r.test_hooks.before_victim_gate.lock().unwrap() = Some(Box::new(move || { let _ = at_gate.lock().unwrap().send(()); }));
        let (done_tx, done) = mpsc::channel::<Pass>();
        let (gate, done) = (Mutex::new(gate), Mutex::new(done));
        let weak = Arc::downgrade(&r);
        let worker: Mutex<Option<thread::JoinHandle<()>>> = Mutex::new(None);
        let worker = Arc::new(worker);
        let spawned = worker.clone();
        let done_tx = Mutex::new(done_tx);
        // codex_resume has read the session as final; the purge runs now.
        *r.test_hooks.resume_validated.lock().unwrap() = Some(Box::new(move || {
            let r = weak.upgrade().unwrap();
            let done_tx = done_tx.lock().unwrap().clone();
            let handle = thread::spawn(move || { let _ = done_tx.send(r.auto_purge_pass().unwrap()); });
            *spawned.lock().unwrap() = Some(handle);
            gate.lock().unwrap().recv_timeout(Duration::from_secs(5)).expect("pass reached its gate");
            let blocked = done.lock().unwrap().recv_timeout(Duration::from_millis(300)).is_err();
            let rows = weak.upgrade().unwrap().db.lock().unwrap().0.query_row("SELECT COUNT(*) FROM events WHERE session_id='cx' AND kind IN ('output','provider')", [], |row| row.get::<_, i64>(0)).unwrap();
            assert!(blocked, "the purge must wait for the resume to relaunch");
            assert_eq!(rows, before, "nothing deleted between the read and the relaunch");
            // Stop here instead of starting a real provider in a unit test.
            anyhow::bail!("test stops before the relaunch")
        }));
        let error = r.codex_request("codex_resume", &json!({"id":"cx","generation":1})).unwrap_err();
        assert!(error.to_string().contains("test stops"), "{error:#}");
        let handle = worker.lock().unwrap().take().unwrap();
        handle.join().unwrap();
        // With the gate released and the session still final, it was a real candidate.
        assert_eq!(saved(&r, "cx"), 0);
        Ok(())
    }

    #[test]
    fn a_failed_purge_adds_no_state_row_and_is_not_retried_until_a_session_ends() -> Result<()> {
        let (_tmp, r) = fixture()?;
        let row = json!({"id":"n","title":"n","kind":"fixture","status":"running","rows":24,"cols":80});
        r.db.lock().unwrap().insert_native(&row)?;
        r.terminal_streams.register(row)?;
        for n in 0..8 { r.db.lock().unwrap().provider_event("n", &json!({"method":"jauria/terminalFrames","params":{"generation":"g","frames":[{"index":n+2,"kind":"output","data":"QQ=="}]}}))?; }
        r.terminal_streams.finish("n", "exited", json!({"exitCode":0}));
        let until = Instant::now() + Duration::from_secs(5);
        while r.db.lock().unwrap().session("n")?.unwrap()["status"] != "exited" || r.terminal_streams.ensure_purgeable("n").is_err() {
            assert!(Instant::now() < until, "final checkpoint not persisted");
            thread::sleep(Duration::from_millis(20));
        }
        r.terminal_streams.cancel_purge("n");
        pressure(&r)?;
        r.db.lock().unwrap().0.execute_batch("CREATE TRIGGER fail_auto BEFORE UPDATE OF kind ON events WHEN NEW.kind='purged' BEGIN SELECT RAISE(ABORT,'injected automatic purge failure'); END;")?;
        let (state_rows, output) = (states(&r, "n"), saved(&r, "n"));
        for _ in 0..3 { assert_eq!(r.auto_purge_pass()?.sessions, 0); }
        assert_eq!((states(&r, "n"), saved(&r, "n")), (state_rows, output), "the observed checkpoint rolled back with the purge");
        assert!(r.retention.failed("n"), "skipped by later passes");
        // A session that ends clears the list; it is tried once more, still with no trace.
        r.retention.finished();
        assert!(!r.retention.failed("n"));
        assert_eq!(r.auto_purge_pass()?.sessions, 0);
        assert_eq!(states(&r, "n"), state_rows);
        r.db.lock().unwrap().0.execute_batch("DROP TRIGGER fail_auto")?;
        r.retention.finished();
        let pass = r.auto_purge_pass()?;
        assert_eq!(pass.sessions, 1);
        assert_eq!(saved(&r, "n"), 0);
        assert_eq!(r.terminal_streams.session("n").unwrap()["history"]["reason"], "automatic_purge");
        Ok(())
    }

    #[test]
    fn with_live_sessions_a_victim_of_many_ranges_waits_and_younger_ones_go() -> Result<()> {
        let (_tmp, r) = fixture()?;
        let live = json!({"id":"live","title":"live","kind":"fixture","status":"running","rows":24,"cols":80});
        r.db.lock().unwrap().insert_native(&live)?;
        r.terminal_streams.register(live)?;
        {
            let mut db = r.db.lock().unwrap();
            db.insert(&json!({"id":"victim","title":"victim","kind":"fixture","status":"running","rows":24,"cols":80}))?;
            // Interleaved with another session: one purged range per row.
            for _ in 0..(LIVE_MAX_RANGES + 5) { db.output("victim", "QUJD")?; db.output("live", "QUJD")?; }
            db.state("victim", "exited", json!({}))?;
            assert_eq!(db.purge_ranges("victim")?, LIVE_MAX_RANGES + 5);
        }
        ended(&r, "young", 6)?;
        assert_eq!(r.db.lock().unwrap().purge_ranges("young")?, 1);
        pressure(&r)?;
        let revision = r.admissions.lock().unwrap().revision;
        let pass = r.auto_purge_pass()?;
        assert!(r.admissions.lock().unwrap().revision > revision, "a purge refreshes the orchestration tree");
        assert_eq!((pass.sessions, saved(&r, "victim"), saved(&r, "young")), (1, LIVE_MAX_RANGES + 5, 0), "the young one goes, the costly one waits");
        // Once no session is live, it is purged at the next pass a session end triggers.
        r.terminal_streams.finish("live", "exited", json!({"exitCode":0}));
        // Its final checkpoint is written asynchronously: wait for it, so whether «live»
        // is skipped (still draining) or purged does not depend on timing.
        let until = Instant::now() + Duration::from_secs(5);
        while r.db.lock().unwrap().session("live")?.unwrap()["status"] != "exited" || r.terminal_streams.ensure_purgeable("live").is_err() {
            assert!(Instant::now() < until, "final checkpoint not persisted");
            thread::sleep(Duration::from_millis(20));
        }
        r.terminal_streams.cancel_purge("live");
        // Oldest first: the ended «live» session may go before it; the victim no longer waits.
        for _ in 0..2 {
            if saved(&r, "victim") == 0 { break; }
            r.retention.finished();
            pressure(&r)?;
            assert!(r.auto_purge_pass()?.sessions >= 1);
        }
        assert_eq!(saved(&r, "victim"), 0);
        Ok(())
    }

    /// A victim with LIVE_MAX_RANGES + 5 purged ranges: its output interleaved
    /// row by row with a session that is running in the store but not live
    /// here (no stream, no worker), so it is never a candidate itself.
    fn costly_victim(r: &Runner) -> Result<()> {
        let mut db = r.db.lock().unwrap();
        db.insert(&json!({"id":"noise","title":"noise","kind":"fixture","status":"running","rows":24,"cols":80}))?;
        db.insert(&json!({"id":"victim","title":"victim","kind":"fixture","status":"running","rows":24,"cols":80}))?;
        for _ in 0..(LIVE_MAX_RANGES + 5) { db.output("victim", "QUJD")?; db.output("noise", "QUJD")?; }
        db.state("victim", "exited", json!({}))?;
        assert_eq!(db.purge_ranges("victim")?, LIVE_MAX_RANGES + 5);
        Ok(())
    }

    /// R2-B1: a session admitted between the unlocked live check and the gate
    /// (start/resume_native/start_codex hold `mutations`) is seen under the gate.
    #[test]
    fn a_session_admitted_before_the_gate_still_holds_back_a_costly_victim() -> Result<()> {
        let (_tmp, r) = fixture()?;
        costly_victim(&r)?;
        pressure(&r)?;
        assert!(!r.has_live_sessions());
        let weak = Arc::downgrade(&r);
        let once = AtomicBool::new(false);
        *r.test_hooks.before_victim_gate.lock().unwrap() = Some(Box::new(move || {
            if once.swap(true, Ordering::AcqRel) { return; }
            let r = weak.upgrade().unwrap();
            let live = json!({"id":"late","title":"late","kind":"fixture","status":"running","rows":24,"cols":80});
            r.db.lock().unwrap().insert_native(&live).unwrap();
            r.terminal_streams.register(live).unwrap();
        }));
        let pass = r.auto_purge_pass()?;
        assert_eq!(pass.sessions, 0, "the costly victim waits once a session is live");
        assert_eq!(saved(&r, "victim"), LIVE_MAX_RANGES + 5);
        assert!(r.retention.failed("victim"), "retried when a session ends");
        *r.test_hooks.before_victim_gate.lock().unwrap() = None;
        r.terminal_streams.finish("late", "exited", json!({"exitCode":0}));
        let until = Instant::now() + Duration::from_secs(5);
        while r.db.lock().unwrap().session("late")?.unwrap()["status"] != "exited" {
            assert!(Instant::now() < until, "final checkpoint not persisted");
            thread::sleep(Duration::from_millis(20));
        }
        r.retention.finished();
        pressure(&r)?;
        r.auto_purge_pass()?;
        assert_eq!(saved(&r, "victim"), 0);
        Ok(())
    }

    /// R2-B2: a Codex worker that finished its work signals retention before its
    /// thread returns; the pass it wakes must not count it as live.
    #[test]
    fn a_codex_worker_done_but_not_yet_returned_is_not_live() -> Result<()> {
        let (_tmp, r) = fixture()?;
        costly_victim(&r)?;
        pressure(&r)?;
        let (control, _rx) = crate::codex_runtime::channel(1);
        let done = Arc::new(AtomicBool::new(false));
        let (release, hold) = mpsc::channel::<()>();
        let (started, running) = mpsc::channel::<()>();
        let flag = done.clone();
        let worker = thread::spawn(move || { let _ = started.send(()); let _ = hold.recv(); flag.store(true, Ordering::Release); let _ = hold.recv(); });
        r.codex_jobs.lock().unwrap().insert("cx".into(), CodexJob { root: r.data_dir.clone(), control, worker, done });
        running.recv_timeout(Duration::from_secs(5)).expect("worker started");
        assert!(r.has_live_sessions(), "a working worker is live");
        assert_eq!(r.auto_purge_pass()?.sessions, 0);
        assert!(r.retention.failed("victim"));
        // Done, and still inside its closure.
        release.send(())?;
        let until = Instant::now() + Duration::from_secs(5);
        while !r.codex_jobs.lock().unwrap()["cx"].done.load(Ordering::Acquire) { assert!(Instant::now() < until); thread::sleep(Duration::from_millis(5)); }
        assert!(!r.codex_jobs.lock().unwrap()["cx"].worker.is_finished());
        assert!(!r.has_live_sessions(), "done means not live, before is_finished()");
        r.retention.finished();
        assert_eq!(r.auto_purge_pass()?.sessions, 1);
        assert_eq!(saved(&r, "victim"), 0);
        drop(release);
        r.codex_jobs.lock().unwrap().remove("cx").unwrap().worker.join().unwrap();
        Ok(())
    }

    #[test]
    fn the_opening_budget_defers_to_the_worker_instead_of_starting_another_victim() -> Result<()> {
        let (_tmp, r) = fixture()?;
        ended(&r, "a", 5)?; ended(&r, "b", 5)?;
        pressure(&r)?;
        let pass = r.auto_purge_pass_until(Some(Instant::now()))?;
        assert!(pass.deferred && pass.sessions == 0);
        assert_eq!((saved(&r, "a"), saved(&r, "b")), (5, 5));
        assert!(OPEN_BUDGET < Duration::from_secs(2), "well inside the window's 4 s");
        Ok(())
    }
}
