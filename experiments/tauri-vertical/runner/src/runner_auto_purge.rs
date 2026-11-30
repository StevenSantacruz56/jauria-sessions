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

#[derive(Debug, Default)]
pub(super) struct Pass {
    pub sessions: u64,
    pub rows: i64,
    pub bytes: i64,
    /// Still at or above the low watermark with no candidate left to try.
    pub exhausted: bool,
}

impl Runner {
    pub(super) fn auto_purge_pass(&self) -> Result<Pass> {
        let mut pass = Pass::default();
        if !self.settings.history_auto_purge() { return Ok(pass); }
        let candidates = {
            let db = self.db.lock().unwrap();
            if !db.history_pressure()? { return Ok(pass); }
            db.auto_purge_candidates()?
        };
        let mut skipped = false;
        for id in candidates {
            if self.quitting.load(Ordering::Acquire) || !self.settings.history_auto_purge() { return Ok(pass); }
            if self.db.lock().unwrap().below_low_watermark()? { return Ok(pass); }
            let _guard = self.mutations.lock().unwrap();
            if self.quitting.load(Ordering::Acquire) { return Ok(pass); }
            // A batch or checkpoint in flight: never wait here, try the next one.
            // Its final checkpoint signals the worker again.
            if self.terminal_streams.ensure_purgeable(&id).is_err() { skipped = true; continue; }
            let result = (|| -> Result<(Option<Value>, bool)> {
                let mut db = self.db.lock().unwrap();
                if let Some(row) = self.terminal_streams.session(&id) { db.native_checkpoint(&row)?; }
                let purged = db.auto_purge_final_output(&id)?;
                Ok((purged, db.ensure_capacity().is_ok()))
            })();
            match result {
                Ok((Some(value), available)) => {
                    self.terminal_streams.purged_with(&id, "automatic_purge");
                    if available { self.terminal_streams.retention_changed(); }
                    pass.sessions += 1;
                    pass.rows += value["freedRetainedEventRows"].as_i64().unwrap_or(0);
                    pass.bytes += value["purgedOutputEncodedBytes"].as_i64().unwrap_or(0);
                }
                // No longer final or nothing saved: revalidation skipped it.
                Ok((None, _)) => self.terminal_streams.cancel_purge(&id),
                Err(error) => {
                    // Rolled back; the next candidate may still succeed.
                    self.terminal_streams.cancel_purge(&id);
                    eprintln!("Borrado automático del historial: no se pudo liberar una sesión: {error:#}");
                    skipped = true;
                }
            }
        }
        pass.exhausted = !skipped && !self.db.lock().unwrap().below_low_watermark()?;
        Ok(pass)
    }

    /// `retention.automaticPurge` is the effective setting (Store does not know
    /// it); `automaticPurgeLast` is the summary of the last pass that freed space.
    pub(super) fn retention_into(&self, retention: &mut Value) {
        if !retention.is_object() { return; }
        retention["automaticPurge"] = json!(self.settings.history_auto_purge());
        retention["automaticPurgeLast"] = self.retention.summary();
    }

    /// Opening: after the persisted states were reconciled, before serving.
    pub(super) fn auto_purge_at_open(&self) {
        match self.auto_purge_pass() {
            Ok(pass) => self.retention.record(pass.sessions, pass.rows, pass.bytes),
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
                // Without candidates, wait until some session ends (or the setting changes).
                if woken.finished { exhausted = false; } else if exhausted { continue; }
                let Some(runner) = weak.upgrade() else { return };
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
