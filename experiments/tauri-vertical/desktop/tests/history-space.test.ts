/** Local history space (1.4.1): fill line, threshold alerts, «Liberar espacio…» order, rebuild collection. */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FreeSpaceCandidate, SessionUsage } from '../src/history-space.ts';
import type { ArchivedFrames } from '../src/view-rebuild.ts';

const temporary = await mkdtemp(join(tmpdir(), 'jauria-history-space-'));
after(() => rm(temporary, { recursive: true, force: true }));
async function load(entry: string) {
  const outfile = join(temporary, `${entry.replace(/\W/g, '-')}.mjs`);
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile, logLevel: 'error' });
  return import(pathToFileURL(outfile).href);
}
const { AutoPurgeNotices, HistorySpaceAlerts, autoPurgeText, freedPart, historyAlertText, historyFill, historyFillLine, historyFullNotice, orderFreeSpace, staleHistoryAlert, tallyEvents, usageLabel } = await load('src/history-space.ts');

test('the runner automatic purge is announced once per pass, with the right number', () => {
  assert.match(autoPurgeText(1), /^Se liberó la salida guardada de 1 sesión terminada /);
  assert.match(autoPurgeText(3), /^Se liberó la salida guardada de 3 sesiones terminadas /);
  assert.match(autoPurgeText(12000), /de 12\.000 sesiones terminadas/);
  let stored: string | null = null;
  const storage = { get: () => stored, set: (value: string) => { stored = value; } };
  const notices = new AutoPurgeNotices(storage);
  const retention = (revision: number, sessions: number) => ({ eventRows: 100, outputRowLimit: 1000, automaticPurgeLast: { revision, sessions } });
  assert.equal(notices.sample('gen', { eventRows: 1 }), null, 'a runner without the summary');
  assert.equal(notices.sample('gen', { automaticPurgeLast: null }), null);
  assert.equal(notices.sample(null, retention(1, 1)), null);
  assert.match(notices.sample('gen', retention(1, 1))!, /1 sesión terminada/);
  assert.equal(notices.sample('gen', retention(1, 1)), null, 'once');
  assert.match(notices.sample('gen', retention(2, 4))!, /4 sesiones terminadas/);
  // A reloaded window remembers the last one; a new runner generation starts over.
  const reloaded = new AutoPurgeNotices(storage);
  assert.equal(reloaded.sample('gen', retention(2, 4)), null);
  assert.match(reloaded.sample('other', retention(1, 2))!, /2 sesiones/);
  // Storage is optional: a throwing one never breaks the notice.
  const broken = new AutoPurgeNotices({ get: () => { throw Error('blocked'); }, set: () => { throw Error('blocked'); } });
  assert.match(broken.sample('gen', retention(1, 1))!, /1 sesión/);
});

test('a threshold notice left on screen is stale once the history went back below it', () => {
  const at = (eventRows: number, extra = {}) => ({ eventRows, outputRowLimit: 1000, ...extra });
  const eighty = historyAlertText(80, at(800));
  assert.equal(staleHistoryAlert(eighty, at(800)), false);
  assert.equal(staleHistoryAlert(eighty, at(500)), true);
  assert.equal(staleHistoryAlert(historyFullNotice, at(1000)), false);
  assert.equal(staleHistoryAlert(historyFullNotice, at(990, { outputRejected: true })), false);
  assert.equal(staleHistoryAlert(historyFullNotice, at(500)), true);
  // The same when it follows «Se liberó…» in one notice.
  assert.equal(staleHistoryAlert(`${autoPurgeText(2)} ${historyFullNotice}`, at(1000)), false);
  assert.equal(staleHistoryAlert(`${autoPurgeText(2)} ${historyFullNotice}`, at(500)), true);
  assert.equal(staleHistoryAlert(`${autoPurgeText(1)} ${eighty}`, at(500)), true);
  assert.equal(staleHistoryAlert(autoPurgeText(1), at(500)), false, 'the freed notice alone is not a threshold notice');
  // What stays when the threshold part goes.
  assert.equal(freedPart(`${autoPurgeText(2)} ${historyFullNotice}`), autoPurgeText(2));
  assert.equal(freedPart(`${autoPurgeText(1)} ${eighty}`), autoPurgeText(1));
  assert.equal(freedPart(historyFullNotice), null);
  assert.equal(freedPart(eighty), null);
  assert.equal(freedPart(autoPurgeText(3)), null, 'nothing to strip');
  assert.equal(staleHistoryAlert('Otra cosa.', at(10)), false);
  assert.equal(staleHistoryAlert(eighty, null), false);
});
const { collectArchivedFrames } = await load('src/view-rebuild.ts');

const MiB = 1024 ** 2;
// The reported case: rows over the admission limit, bytes low.
const fullByRows = { outputEncodedBytes: 22.6 * MiB, maxOutputEncodedBytes: 128 * MiB, eventRows: 196086, outputRowLimit: 195904, outputRejected: true, atCapacity: true };

test('fill line: the fuller of rows and bytes, both amounts and one word for rows', () => {
  assert.equal(historyFillLine({ outputEncodedBytes: 22.6 * MiB, maxOutputEncodedBytes: 128 * MiB, eventRows: 188900, outputRowLimit: 195904, outputRejected: false, atCapacity: false }),
    'Historial local: 96 % lleno (188.900 de 195.904 registros · 22,6 MiB de 128 MiB).');
  assert.equal(historyFillLine({ outputEncodedBytes: 120 * MiB, maxOutputEncodedBytes: 128 * MiB, eventRows: 10, outputRowLimit: 195904 }),
    'Historial local: 93 % lleno (10 de 195.904 registros · 120 MiB de 128 MiB).');
  assert.equal(historyFillLine(fullByRows), 'Historial local: lleno (196.086 de 195.904 registros · 22,6 MiB de 128 MiB).');
  assert.equal(historyFill({ eventRows: 99_999, outputRowLimit: 100_000 })!.percent, 99, 'never rounds up to a full budget');
});

test('fill line with an older runner: missing keys are left out, never an error', () => {
  assert.equal(historyFillLine({ outputEncodedBytes: 64 * MiB, maxOutputEncodedBytes: 128 * MiB, eventRows: 5 }), 'Historial local: 50 % lleno (64 MiB de 128 MiB).');
  assert.equal(historyFillLine({ eventRows: 5 }), 'Historial local: sin datos de uso de este runner.');
  assert.equal(historyFillLine(undefined), 'Historial local: sin datos de uso de este runner.');
  assert.equal(historyFillLine({ outputRejected: true }), 'Historial local: lleno.');
  // `atCapacity` also means «no room for session metadata»: with output space left it is not «lleno».
  assert.equal(historyFillLine({ atCapacity: true }), 'Historial local: sin datos de uso de este runner.');
  assert.equal(historyFill({ outputEncodedBytes: 3 * MiB, maxOutputEncodedBytes: 128 * MiB, eventRows: 10, outputRowLimit: 1000, atCapacity: true })!.full, false);
  assert.equal(historyFill({ outputEncodedBytes: 3 * MiB, maxOutputEncodedBytes: 128 * MiB, eventRows: 1000, outputRowLimit: 1000 })!.full, true);
  assert.equal(historyFillLine({ outputEncodedBytes: Number.NaN, maxOutputEncodedBytes: 0, eventRows: -1, outputRowLimit: 10 } as never), 'Historial local: sin datos de uso de este runner.');
  assert.equal(historyFill(null), null);
});

test('alerts: one per threshold with hysteresis, «full» once while the runner rejects output', () => {
  const alerts = new HistorySpaceAlerts();
  const at = (rows: number, extra = {}) => ({ eventRows: rows, outputRowLimit: 1000, outputEncodedBytes: 1, maxOutputEncodedBytes: 1000, ...extra });
  assert.equal(alerts.sample(at(500)), null);
  assert.equal(alerts.sample(at(800)), 80);
  assert.equal(alerts.sample(at(850)), null, 'same threshold, no repeat');
  assert.equal(alerts.sample(at(960)), 95);
  assert.equal(alerts.sample(at(990)), null);
  assert.equal(alerts.sample(at(1000, { outputRejected: true, atCapacity: true })), 'full');
  assert.equal(alerts.sample(at(1000, { outputRejected: true, atCapacity: true })), null, 'full is said once');
  assert.equal(alerts.sample(at(940)), null, 'a purge that frees a little does not rearm 95 or 80');
  assert.equal(alerts.sample(at(700)), null);
  assert.equal(alerts.sample(at(810)), 80, 'below 75 % the 80 % alert rearms');
  assert.equal(alerts.sample(undefined), null, 'no retention, no alert');
});

test('alerts at startup: a profile that opens full says «full» first, with low bytes', () => {
  const alerts = new HistorySpaceAlerts();
  assert.equal(alerts.sample(fullByRows), 'full');
  assert.equal(alerts.sample(fullByRows), null);
  assert.equal(historyAlertText('full'), historyFullNotice);
  assert.equal(historyFullNotice, 'El historial local está lleno. Tus sesiones siguen funcionando, pero su salida nueva no se guarda y puede perderse de la vista.');
  const opening95 = new HistorySpaceAlerts();
  assert.equal(opening95.sample({ eventRows: 960, outputRowLimit: 1000 }), 95, 'opening at 95 % skips 80');
  assert.match(historyAlertText(95, { eventRows: 960, outputRowLimit: 1000 }), /^El historial local está al 96 % \(960 de 1000 registros\)\./);
  const legacy = new HistorySpaceAlerts();
  assert.equal(legacy.sample({ outputEncodedBytes: 81, maxOutputEncodedBytes: 100, eventRows: 1 }), 80, 'bytes only (1.3.x)');
});

test('free space: largest share of the budget first, uncounted last, ties keep the recent-first order', () => {
  const retention = { outputRowLimit: 1000, maxOutputEncodedBytes: 1000 };
  const c = (id: string, usage: SessionUsage | null): FreeSpaceCandidate => ({ id, title: id, kind: 'claude', status: 'exited', usage });
  const ordered = orderFreeSpace([c('pending', null), c('bytes', { rows: 10, bytes: 600 }), c('rows', { rows: 700, bytes: 10 }), c('none', { rows: 0, bytes: 0 }), c('tie-a', { rows: 100, bytes: 0 }), c('tie-b', { rows: 100, bytes: 0 })], retention);
  assert.deepEqual(ordered.map((x: FreeSpaceCandidate) => x.id), ['rows', 'bytes', 'tie-a', 'tie-b', 'none', 'pending']);
  const legacy = orderFreeSpace([c('a', { rows: 900, bytes: 1 }), c('b', { rows: 1, bytes: 2 })], { maxOutputEncodedBytes: 1000 });
  assert.deepEqual(legacy.map((x: FreeSpaceCandidate) => x.id), ['b', 'a'], 'without a row limit only bytes count');
  assert.equal(usageLabel(null), 'Calculando…');
  assert.equal(usageLabel({ rows: 0, bytes: 0 }), 'Sin salida guardada');
  assert.equal(usageLabel({ rows: 188_880, bytes: 20 * MiB }), 'Libera 188.880 registros · 20 MiB');
  assert.equal(usageLabel({ rows: 1, bytes: 1024 }), 'Libera 1 registro · < 0,1 MiB');
});

test('tally counts what purge removes: output and provider events, not state, resize or markers', () => {
  const tally = new Map<string, SessionUsage>();
  tallyEvents([
    { sessionId: 'a', kind: 'output', data: 'AAAA' }, { sessionId: 'a', kind: 'provider', data: '{"x":1}' },
    { sessionId: 'a', kind: 'state', data: '{"status":"exited"}' }, { sessionId: 'a', kind: 'resize', data: '{}' },
    { sessionId: 'b', kind: 'purged', data: '{"firstSeq":1,"lastSeq":9}' }, { sessionId: 'b', kind: 'output', data: 'BB==' },
  ], tally);
  assert.deepEqual(Object.fromEntries(tally), { a: { rows: 2, bytes: 11 }, b: { rows: 1, bytes: 4 } });
});

test('rebuild of a session trimmed by the runner keeps only the retained frames and is not partial (1.4.1)', () => {
  const batch = (frames: unknown[]) => JSON.stringify({ method: 'jauria/terminalFrames', params: { generation: 'g', frames } });
  const out = (index: number, text: string) => ({ index, kind: 'output', data: btoa(text) });
  const rolling = '{"firstSeq":1,"lastSeq":4,"reason":"session_rolling_history_trim"}';
  const into: ArchivedFrames = { frames: [], purged: false, trimmed: false };
  // A trim during the read: frames read before its marker are older than what it keeps.
  collectArchivedFrames(into, { seq: 2, sessionId: 'a', kind: 'provider', data: batch([{ index: 1, kind: 'resize', data: { rows: 24, cols: 80 } }, out(2, 'old')]) }, 'a', 'g');
  collectArchivedFrames(into, { seq: 4, sessionId: 'a', kind: 'purged', data: rolling }, 'a', 'g');
  collectArchivedFrames(into, { seq: 5, sessionId: 'b', kind: 'purged', data: rolling }, 'a', 'g');
  collectArchivedFrames(into, { seq: 6, sessionId: 'a', kind: 'provider', data: batch([out(50, 'kept'), out(51, 'more')]) }, 'a', 'g');
  assert.deepEqual(into.frames.map((f: { index: number }) => f.index), [50, 51]);
  assert.equal(into.rolled, true);
  assert.equal(into.purged, false, 'a rolling trim is not a purge or a hole');
  assert.equal(into.marker, rolling, 'the rebuilt view opens with the rolling line');
  // An explicit purge after the trim: the LAST marker's reason opens the view (Codex review).
  const explicit = '{"firstSeq":7,"lastSeq":7,"reason":"explicit_history_purge"}';
  collectArchivedFrames(into, { seq: 7, sessionId: 'a', kind: 'purged', data: explicit }, 'a', 'g');
  assert.equal(into.purged, true);
  assert.equal(into.rolled, false);
  assert.equal(into.marker, explicit);
  assert.deepEqual(into.frames, [], 'purged output is never painted again (Codex review r2)');
});

test('a purge that lands during a rebuild drops the frames of earlier pages, even when its marker covers only later runs (Codex review r2)', () => {
  const batch = (frames: unknown[]) => JSON.stringify({ method: 'jauria/terminalFrames', params: { generation: 'g', frames } });
  const into: ArchivedFrames = { frames: [], purged: false, trimmed: false };
  collectArchivedFrames(into, { seq: 3, sessionId: 'a', kind: 'provider', data: batch([{ index: 1, kind: 'resize', data: { rows: 24, cols: 80 } }, { index: 2, kind: 'output', data: btoa('page one') }]) }, 'a', 'g');
  // Page two, after «Borrar salida…»: the markers of runs already read sit behind the cursor.
  collectArchivedFrames(into, { seq: 9, sessionId: 'a', kind: 'purged', data: '{"firstSeq":7,"lastSeq":9,"reason":"automatic_history_purge"}' }, 'a', 'g');
  assert.deepEqual(into.frames, []);
  assert.equal(into.purged, true);
});

test('rebuild collects one generation in order, ignores other sessions and flags purged ranges', () => {
  const into: ArchivedFrames = { frames: [], purged: false, trimmed: false };
  const batch = (generation: string, frames: unknown[]) => JSON.stringify({ method: 'jauria/terminalFrames', params: { generation, frames } });
  const resize = { index: 1, kind: 'resize', data: { rows: 24, cols: 80 } };
  const out = (index: number, text: string) => ({ index, kind: 'output', data: btoa(text) });
  collectArchivedFrames(into, { seq: 1, sessionId: 'a', kind: 'provider', data: batch('old', [resize, out(2, 'old')]) }, 'a', 'g');
  collectArchivedFrames(into, { seq: 2, sessionId: 'a', kind: 'provider', data: batch('g', [resize, out(2, 'one')]) }, 'a', 'g');
  collectArchivedFrames(into, { seq: 3, sessionId: 'b', kind: 'provider', data: batch('g', [resize, out(2, 'other')]) }, 'a', 'g');
  collectArchivedFrames(into, { seq: 4, sessionId: 'a', kind: 'provider', data: batch('g', [out(2, 'one'), out(3, 'two')]) }, 'a', 'g');
  assert.deepEqual(into.frames.map((f: { index: number }) => f.index), [1, 2, 3]);
  assert.equal(into.purged, false);
  collectArchivedFrames(into, { seq: 5, sessionId: 'a', kind: 'purged', data: '{}' }, 'a', 'g');
  assert.equal(into.purged, true);
  const capped: ArchivedFrames = { frames: [], purged: false, trimmed: false };
  collectArchivedFrames(capped, { seq: 1, sessionId: 'a', kind: 'provider', data: batch('g', [resize, out(2, 'aaaa'), out(3, 'bbbb')]) }, 'a', 'g', undefined, 12);
  assert.deepEqual(capped.frames.map((f: { index: number }) => f.index), [3], 'over the memory cap the oldest frames go first');
  assert.equal(capped.trimmed, true);
});
