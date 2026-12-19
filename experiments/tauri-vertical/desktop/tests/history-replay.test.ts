/** Reading a session's saved history (1.4.4): page validity, which errors are retried, the tail answer and its line. Pure. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { historyExcerpt, historyPageLimit, historyProgress, historyTailBytes, loadAllColumn, mebibytes, omittedLine, parseTailStart, tailOmits, transientHistoryError, validArchivePage } from '../src/history-replay.ts';
import { TerminalStreamCursor, type TerminalFrame } from '../src/terminal-stream.ts';

test('pages stay within the bridge and runner limits; the tail size is within the bridge range', () => {
  assert.ok(historyPageLimit <= 256);
  assert.ok(historyTailBytes >= 262_144 && historyTailBytes <= 16_777_216, "within the runner and bridge bounds");
});

test('B3a: an empty page that says there is more is invalid (no loop without a pause)', () => {
  assert.equal(validArchivePage({ events: [], hasMore: true, lastSeq: 0 }), false);
  assert.equal(validArchivePage({ events: [], hasMore: false }), true);
  assert.equal(validArchivePage({ events: [{}], hasMore: true }), true);
  for (const bad of [null, undefined, {}, { events: [] }, { events: 'x', hasMore: false }, { events: [], hasMore: 'no' }]) assert.equal(validArchivePage(bad), false, JSON.stringify(bad));
});

test('B3b: only passing bridge failures are retried; the runner’s own answers fail at once', () => {
  for (const text of ['Runner no respondió a tiempo', 'Runner no disponible; pulsa Conectar / Reintentar', 'No se pudo enviar al runner']) assert.equal(transientHistoryError(text), true, text);
  for (const text of ['Unknown session', 'Respuesta de historial inválida.', 'Cursor o límite de historial inválido', 'Operación no permitida', '']) assert.equal(transientHistoryError(text), false, text);
});

test('session_tail_start answer: four non-negative integers, or a full read', () => {
  assert.deepEqual(parseTailStart({ after: 120, skippedFrames: 900, skippedBytes: 22_000_000, totalBytes: 26_000_000, extra: 1 }), { after: 120, skippedFrames: 900, skippedBytes: 22_000_000, totalBytes: 26_000_000 });
  for (const bad of [null, {}, { after: -1, skippedFrames: 0, skippedBytes: 0, totalBytes: 0 }, { after: 1.5, skippedFrames: 0, skippedBytes: 0, totalBytes: 0 },
    { after: 1, skippedFrames: '2', skippedBytes: 0, totalBytes: 0 }, { after: 1, skippedFrames: 0, skippedBytes: 10, totalBytes: 5 }]) assert.equal(parseTailStart(bad), null, JSON.stringify(bad));
  assert.equal(tailOmits(parseTailStart({ after: 0, skippedFrames: 0, skippedBytes: 0, totalBytes: 100 })), false, 'everything fits: no line');
  assert.equal(tailOmits(parseTailStart({ after: 9, skippedFrames: 0, skippedBytes: 0, totalBytes: 100 })), false);
  assert.equal(tailOmits(parseTailStart({ after: 9, skippedFrames: 3, skippedBytes: 2048, totalBytes: 9000 })), true);
  assert.equal(tailOmits(null), false);
});

test('the omitted line says how much and carries «Cargar todo»', () => {
  assert.equal(mebibytes(22 * 1024 * 1024), '22 MiB');
  assert.equal(mebibytes(4.5 * 1024 * 1024), '4,5 MiB');
  assert.equal(mebibytes(1000), '< 0,1 MiB');
  const line = omittedLine(22 * 1024 * 1024);
  assert.match(line, /\[Salida anterior omitida: 22 MiB · Cargar todo\]/);
  assert.ok(line.endsWith('\r\n'));
  const row = '[Salida anterior omitida: 22 MiB · Cargar todo]';
  assert.equal(row.slice(loadAllColumn(row), loadAllColumn(row) + 'Cargar todo'.length), 'Cargar todo');
  assert.equal(loadAllColumn('Cargar todo'), -1, 'only in the omitted line');
});

test('progress never says 100 % before the read ends', () => {
  assert.equal(historyProgress(0, 0, 100), 0);
  assert.equal(historyProgress(0, 50, 100), 50);
  assert.equal(historyProgress(0, 100, 100), 99);
  assert.equal(historyProgress(10, 5, 100), 0);
  assert.equal(historyProgress(10, 10, 10), 0);
});

test('a tail replay starts at a later frame without a hole; a later jump is still one', async () => {
  const cursor = new TerminalStreamCursor('g');
  const painted: number[] = []; let gaps = 0;
  const consumer = { frame: async (f: TerminalFrame) => { painted.push(f.index); }, gap: async () => { gaps++; } };
  const out = (index: number): TerminalFrame => ({ index, kind: 'output', data: btoa(`F${index}`) });
  cursor.expectTail();
  await cursor.consume('g', [out(500), out(501)], consumer);
  assert.deepEqual(painted, [500, 501]); assert.equal(gaps, 0); assert.equal(cursor.desynchronized, false);
  await cursor.consume('g', [out(510)], consumer);
  assert.equal(gaps, 1, 'only the first frame of the tail is expected');
});

test('local excerpt bounds rows scanned and displayed, preserves order and strips controls', () => {
  const rows = Array.from({ length: 18 }, (_, i) => String(18 - i));
  assert.equal(historyExcerpt(['', '', ...rows]), rows.slice(0, 12).reverse().join('\n'));
  assert.equal(historyExcerpt(['😀' + 'a'.repeat(1199)]), 'a'.repeat(1199));
  assert.equal(historyExcerpt(['abc\x00\u202edef', '<html>']), '<html>\nabcdef');
  assert.equal(historyExcerpt([]), '');
  function *empty() { for (let i = 0; i < 256; i++) yield ''; throw Error('unbounded scan'); }
  assert.equal(historyExcerpt(empty()), '');
});

test('excerpt counts Unicode separators, lone CR and CRLF as individual line breaks', () => {
  const rows = Array.from({ length: 20 }, (_, i) => 'fila ' + i);
  for (const separator of ['\u2028', '\u2029', '\r', '\r\n']) {
    assert.equal(historyExcerpt([rows.join(separator)]), rows.slice(-12).join('\n'));
    assert.equal(historyExcerpt(['última', rows.join(separator)]), [...rows.slice(-11), 'última'].join('\n'));
  }
});
