//! Automatic retention of final sessions' saved output (1.4.1): the wake-up
//! signal of the single worker and the summary `status.retention` publishes.
//!
//! Signals only set a flag under a short mutex and notify; they never touch
//! SQLite, so the archive writer and the structured Codex path can raise them
//! after a write without waiting. The pass itself lives in `runner_auto_purge.rs`.
use serde_json::{Value, json};
use std::{collections::HashSet, sync::{Condvar, Mutex}, time::{Duration, Instant}};

/// Backup check when no signal arrives (a missed wake-up, a quota changed by
/// hand). Cheap: one `storage_meta` read when nothing is near the limit.
pub const BACKUP_CHECK: Duration = Duration::from_secs(300);

#[derive(Default)]
struct Flags { pressure: bool, finished: bool, stop: bool }

#[derive(Default)]
struct Summary { revision: u64, sessions: u64, rows: i64, bytes: i64 }

/// What woke the worker. A timeout is the backup check: it counts as `pressure`
/// and sets `backup`.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Woken { pub pressure: bool, pub finished: bool, pub stop: bool, pub backup: bool }

#[derive(Default)]
pub struct Wake { flags: Mutex<Flags>, cv: Condvar, summary: Mutex<Summary>, failed: Mutex<HashSet<String>>,
    /// When the last backup check happened (None: not waited yet). The next one
    /// is due at a fixed interval from it, whatever signals arrive meanwhile.
    last_backup: Mutex<Option<Instant>> }

impl Wake {
    /// Rows or bytes reached 80 % of their quota, or output was rejected.
    pub fn pressure(&self) { self.set(|f| f.pressure = true); }
    /// A session reached a persisted final state (or the setting was enabled):
    /// candidates may exist now even if the last pass found none, and sessions
    /// whose purge failed are tried again.
    pub fn finished(&self) {
        self.failed.lock().unwrap_or_else(|e| e.into_inner()).clear();
        self.set(|f| f.finished = true);
    }
    /// A purge of this session failed (and rolled back): skip it until `finished`
    /// or the next backup check, so a persistent failure costs at most one
    /// attempt per BACKUP_CHECK and a transient one recovers on its own.
    pub fn mark_failed(&self, id: &str) { self.failed.lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_owned()); }
    pub fn failed(&self, id: &str) -> bool { self.failed.lock().unwrap_or_else(|e| e.into_inner()).contains(id) }
    pub fn stop(&self) { self.set(|f| f.stop = true); }

    fn set(&self, change: impl FnOnce(&mut Flags)) {
        change(&mut self.flags.lock().unwrap_or_else(|e| e.into_inner()));
        self.cv.notify_all();
    }

    /// Waits for a signal or the backup check, and clears what it returns. The
    /// backup check is due `interval` after the previous one (an absolute
    /// deadline: continuous pressure signals do not postpone it); it is reported
    /// as pressure and forgets failed sessions.
    pub fn wait(&self, interval: Duration) -> Woken {
        let due = {
            let mut last = self.last_backup.lock().unwrap_or_else(|e| e.into_inner());
            *last.get_or_insert_with(Instant::now) + interval
        };
        let mut flags = self.flags.lock().unwrap_or_else(|e| e.into_inner());
        if !(flags.pressure || flags.finished || flags.stop) {
            let left = due.saturating_duration_since(Instant::now());
            flags = self.cv.wait_timeout(flags, left).unwrap_or_else(|e| e.into_inner()).0;
        }
        let backup = Instant::now() >= due;
        if backup {
            flags.pressure = true;
            *self.last_backup.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
            self.failed.lock().unwrap_or_else(|e| e.into_inner()).clear();
        }
        let woken = Woken { pressure: flags.pressure, finished: flags.finished, stop: flags.stop, backup };
        flags.pressure = false; flags.finished = false;
        woken
    }

    /// Pause between passes; other signals stay pending. True on stop.
    pub fn rest(&self, pause: Duration) -> bool {
        let flags = self.flags.lock().unwrap_or_else(|e| e.into_inner());
        let (flags, _) = self.cv.wait_timeout_while(flags, pause, |f| !f.stop).unwrap_or_else(|e| e.into_inner());
        flags.stop
    }

    /// Records a pass that freed at least one session.
    pub fn record(&self, sessions: u64, rows: i64, bytes: i64) {
        if sessions == 0 { return; }
        let mut summary = self.summary.lock().unwrap_or_else(|e| e.into_inner());
        summary.revision += 1;
        *summary = Summary { revision: summary.revision, sessions, rows, bytes };
    }

    /// `status.retention.automaticPurgeLast`: the last pass of this runner
    /// generation that freed something, or null. `revision` grows by one per
    /// such pass, so a window announces each one once.
    pub fn summary(&self) -> Value {
        let summary = self.summary.lock().unwrap_or_else(|e| e.into_inner());
        if summary.revision == 0 { return Value::Null; }
        json!({"revision":summary.revision,"sessions":summary.sessions,"freedEventRows":summary.rows,"freedOutputEncodedBytes":summary.bytes})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signals_are_consumed_once_and_timeout_is_a_backup_check() {
        let wake = Wake::default();
        wake.finished();
        assert_eq!(wake.wait(Duration::from_secs(5)), Woken { pressure: false, finished: true, stop: false, backup: false });
        assert_eq!(wake.wait(Duration::from_millis(1)), Woken { pressure: true, finished: false, stop: false, backup: true });
        wake.stop();
        assert!(wake.wait(Duration::from_secs(5)).stop);
        assert!(wake.wait(Duration::from_millis(1)).stop, "stop is sticky");
    }

    #[test]
    fn failed_sessions_are_forgotten_at_the_backup_check_not_on_pressure() {
        let wake = Wake::default();
        wake.mark_failed("s");
        wake.pressure();
        let woken = wake.wait(Duration::from_secs(5));
        assert!(woken.pressure && !woken.backup);
        assert!(wake.failed("s"), "a pressure signal does not retry it");
        let woken = wake.wait(Duration::from_millis(1));
        assert!(woken.backup && woken.pressure);
        assert!(!wake.failed("s"), "the backup check (every BACKUP_CHECK) tries it again");
        wake.mark_failed("s");
        wake.finished();
        assert!(!wake.failed("s"));
    }

    #[test]
    fn continuous_pressure_does_not_postpone_the_backup_check() {
        let wake = Wake::default();
        wake.pressure();
        assert!(!wake.wait(BACKUP_CHECK).backup, "the first interval starts now");
        wake.mark_failed("s");
        // A signal arrives in every interval; the last check was more than one ago.
        for _ in 0..3 {
            *wake.last_backup.lock().unwrap() = Some(Instant::now() - BACKUP_CHECK / 2);
            wake.pressure();
            let woken = wake.wait(BACKUP_CHECK);
            assert!(woken.pressure && !woken.backup);
        }
        *wake.last_backup.lock().unwrap() = Some(Instant::now() - BACKUP_CHECK - Duration::from_secs(1));
        wake.pressure();
        let woken = wake.wait(BACKUP_CHECK);
        assert!(woken.backup, "due by the clock, although a signal was pending");
        assert!(!wake.failed("s"));
        wake.pressure();
        assert!(!wake.wait(BACKUP_CHECK).backup, "the next one is an interval later");
    }

    #[test]
    fn summary_counts_only_passes_that_freed_something() {
        let wake = Wake::default();
        assert_eq!(wake.summary(), Value::Null);
        wake.record(0, 0, 0);
        assert_eq!(wake.summary(), Value::Null);
        wake.record(1, 188_880, 22_000_000);
        wake.record(2, 10, 20);
        assert_eq!(wake.summary(), json!({"revision":2,"sessions":2,"freedEventRows":10,"freedOutputEncodedBytes":20}));
    }
}
