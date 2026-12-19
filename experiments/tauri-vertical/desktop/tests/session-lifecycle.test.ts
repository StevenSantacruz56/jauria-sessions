/** Session lifecycle (1.4.0): categories, labels, recovery and the dismissed view metadata. Synthetic values only. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { CLOSED, category, categoryLabel, claudeIdentity, resumeClaude, continuation, dismissedKey, dismissedLimit, endCause, interruptionCause, interruptionDetail, isClosed, lifecycleIncident, lifecycleLabel, orderRecent, processClosed, readDismissed, saveDismissed, withDismissed } from '../src/session-lifecycle.ts';

test('every runner state has one of four categories; unknown states are Sin confirmar', () => {
  const expected: Record<string, string> = {
    starting: 'open', running: 'open', needs_attention: 'unconfirmed', interrupted: 'interrupted', failed: 'interrupted', released: 'ended',
    exited: 'ended', stopped: 'ended', '': 'unconfirmed', future_status: 'unconfirmed', recuperando: 'unconfirmed', constructor: 'unconfirmed', __proto__: 'unconfirmed',
  };
  for (const [status, value] of Object.entries(expected)) assert.equal(category(status), value, status);
  // Dismissed or continued: an interrupted one is Terminada; nothing else changes.
  for (const status of ['interrupted', 'failed']) assert.equal(category(status, true), 'ended');
  for (const status of ['running', 'needs_attention', 'exited', 'released']) assert.equal(category(status, true), category(status));
});

test('labels: four words, «Abriendo» while it starts, and the reason of an interruption', () => {
  assert.deepEqual((['open', 'unconfirmed', 'interrupted', 'ended'] as const).map(categoryLabel), ['Abierta', 'Sin confirmar — ocupa plaza', 'Interrumpida', 'Terminada']);
  const labels: Record<string, string> = { starting: 'Abriendo', running: 'Abierta', exited: 'Terminada', stopped: 'Terminada', released: 'Terminada', failed: 'Interrumpida', interrupted: 'Interrumpida', needs_attention: 'Sin confirmar — ocupa plaza', odd: 'Sin confirmar — ocupa plaza' };
  for (const [status, label] of Object.entries(labels)) assert.equal(lifecycleLabel(status), label, status);
  assert.equal(interruptionDetail('interrupted'), 'Interrupción con causa sin confirmar');
  assert.equal(interruptionDetail('failed'), 'No se inició');
  assert.equal(interruptionDetail('failed', { reason: 'spawn' }), 'No se inició');
  assert.equal(interruptionDetail('failed', { exitCode: 1 }), 'Terminó con un error', 'it ran: never «No se inició»');
  assert.equal(interruptionDetail('failed', { exitCode: 1, outputNotRetained: true }), 'Se detuvo y su último tramo de salida no quedó guardado');
  assert.equal(interruptionDetail('interrupted', { exitCode: 1 }), 'Interrupción con causa sin confirmar');
  assert.equal(interruptionDetail('released'), '', '1.4.4: a freed slot is Terminada, its cause is in endCause');
  assert.equal(interruptionDetail('exited'), '');
});

test('1.4.4: the runner\'s shutdown is its own cause of an Interrumpida, without an alert', () => {
  assert.equal(interruptionCause({ cause: 'shutdown' }), 'shutdown');
  assert.equal(interruptionCause({ cause: 'crash' }), 'crash');
  for (const detail of [undefined, null, {}, { cause: 'user' }, { cause: 1 }]) assert.equal(interruptionCause(detail), null);
  assert.equal(interruptionDetail('interrupted', { cause: 'shutdown', exitCode: 1, signaled: true }), 'Interrumpida por apagado del runner (al reiniciar o actualizar Jauría)');
  assert.equal(interruptionDetail('interrupted', { cause: 'crash' }), 'El runner se cerró inesperadamente y el proceso ya no existe');
  assert.equal(interruptionDetail('interrupted', { cause: 'future' }), 'Interrupción con causa sin confirmar', 'an unknown cause reads as the generic one');
  assert.equal(category('interrupted'), 'interrupted');
  assert.equal(lifecycleIncident('interrupted', { cause: 'shutdown' }), false, 'it waits in Interrumpidas, no bell');
  assert.equal(lifecycleIncident('interrupted', { cause: 'crash' }), true);
  assert.equal(lifecycleIncident('interrupted'), true);
  // Continuar conversación is offered as for any interruption (the cause changes the text only).
  assert.equal(continuation({ kind: 'claude', status: 'interrupted', pid: 42, detail: { cause: 'shutdown' } }, { nativeResume: true }, 'present').action, 'continue');
  // Runner PR #5 (deb4eef): a structured Codex conversation cut by the shutdown also ends interrupted/shutdown, without exitCode.
  const structured = { kind: 'codex', status: 'interrupted', transport: 'app-server', detail: { cause: 'shutdown' } };
  assert.equal(interruptionDetail(structured.status, structured.detail), 'Interrumpida por apagado del runner (al reiniciar o actualizar Jauría)');
  assert.equal(endCause(structured.status, structured.detail), 'Interrumpida por apagado del runner (al reiniciar o actualizar Jauría)');
  assert.equal(lifecycleIncident(structured.status, structured.detail), false);
  assert.equal(category(structured.status), 'interrupted');
  assert.equal(continuation({ ...structured, codex: { nativeThreadId: 't', generation: 1 } }, { nativeResume: true, codex: true }, 'present').action, 'continue', 'with turns: Continuar conversación');
  assert.equal(continuation({ ...structured, codex: { nativeThreadId: null } }, { nativeResume: true }).action, 'restart');
});

test('1.4.4: how a closed session ended, for the Historial header', () => {
  assert.equal(endCause('exited', { exitCode: 0, signaled: false }), 'Terminó por su cuenta (código 0)');
  assert.equal(endCause('exited', { exitCode: 2 }), 'Terminó con error (código 2)');
  assert.equal(endCause('exited', { waitResult: { exitCode: 3 } }), 'Terminó con error (código 3)');
  assert.equal(endCause('exited', { exitCode: 1, signaled: true, wait: 'Killed: 9' }), 'Terminó por una señal (Killed: 9)');
  assert.equal(endCause('exited', { exitCode: 1, signaled: true, wait: 'x'.repeat(41) }), 'Terminó por una señal', 'a long wait text is left out');
  assert.equal(endCause('exited', { exitCode: 1, signaled: true, wait: 'a\nb' }), 'Terminó por una señal', 'never a control character');
  assert.equal(endCause('exited'), 'Terminó por su cuenta');
  assert.equal(endCause('stopped', { exitCode: 1, signaled: true, wait: 'Killed: 9' }), 'Se detuvo desde Jauría (Terminar o apagado del runner)');
  assert.equal(endCause('released'), 'Se liberó la plaza');
  assert.equal(endCause('interrupted', { cause: 'shutdown' }), 'Interrumpida por apagado del runner (al reiniciar o actualizar Jauría)');
  assert.equal(endCause('interrupted'), 'Interrupción con causa sin confirmar');
  assert.equal(endCause('failed'), 'Fallo con causa sin confirmar');
  assert.equal(endCause('failed', { fault: true, waitConfirmed: true, reason: 'private' }), 'Falló la conexión con el proveedor');
  assert.equal(endCause('failed', { reason: 'spawn' }), 'No se inició');
  for (const status of ['running', 'starting', 'needs_attention', 'odd']) assert.equal(endCause(status, { exitCode: 0 }), '');
});

test('closed states free the slot; lifecycle incidents exclude the person’s own Liberar plaza', () => {
  assert.deepEqual([...CLOSED], ['exited', 'stopped', 'failed', 'interrupted', 'released']);
  assert.throws(() => (CLOSED as string[]).push('x'));
  for (const status of ['starting', 'running', 'needs_attention', 'odd']) assert.equal(isClosed(status), false);
  assert.deepEqual(['needs_attention', 'failed', 'interrupted', 'odd', 'released', 'exited', 'stopped', 'running', 'starting'].filter(lifecycleIncident), ['needs_attention', 'failed', 'interrupted', 'odd']);
});

test('Liberar plaza does not confirm the process ended', () => {
  assert.equal(processClosed('released'), false);
  for (const status of ['exited', 'stopped', 'failed', 'interrupted']) assert.equal(processClosed(status), true);
});

test('one recovery rule per provider (plan C.4)', () => {
  const caps = { nativeResume: true, codex: true };
  const claude = { kind: 'claude', status: 'interrupted', pid: 42 };
  assert.equal(continuation(claude, caps).action, 'check', 'a PID does not prove a Claude identity');
  assert.equal(continuation(claude, caps, 'present').action, 'continue');
  assert.deepEqual(continuation(claude, caps, 'none'), { action: 'restart', note: 'No se registró la identidad de la conversación.' });
  const fresh = { action: 'restart', note: 'Se abre una sesión nueva en la misma carpeta.' };
  assert.deepEqual(continuation({ kind: 'claude', status: 'interrupted' }, caps), fresh, 'no PID: never started');
  assert.deepEqual(continuation({ ...claude, status: 'failed' }, caps), fresh, 'failed with no recorded exit: never started');
  // A failure after running (a recorded exit, or lost output) recovers like any interruption of its kind.
  assert.equal(continuation({ ...claude, status: 'failed', detail: { exitCode: 1 } }, caps, 'present').action, 'continue');
  assert.equal(continuation({ kind: 'codex', status: 'failed', pid: 1, detail: { exitCode: 1, outputNotRetained: true } }, caps).note, 'Codex en terminal no permite continuar la conversación.');
  assert.deepEqual(continuation({ kind: 'codex', status: 'failed', transport: 'app-server', codex: { nativeThreadId: 't' }, detail: { exitCode: 1 } }, caps), fresh, 'structured Codex: a failure is never continued');
  assert.match(continuation(claude, { nativeResume: false }).note, /runner/);
  assert.equal(continuation(claude, { nativeResume: false }).action, 'restart', 'runner 1.3.x without native resume');
  assert.deepEqual(continuation({ kind: 'codex', status: 'interrupted', pid: 1 }, caps), { action: 'restart', note: 'Codex en terminal no permite continuar la conversación.' });
  assert.equal(continuation({ kind: 'codex', status: 'interrupted', transport: 'app-server', codex: { nativeThreadId: 't', generation: 1 } }, caps, 'present').action, 'continue', 'structured Codex with a thread');
  assert.equal(continuation({ kind: 'codex', status: 'interrupted', transport: 'app-server', codex: { nativeThreadId: null } }, caps).action, 'restart');
  assert.equal(continuation({ kind: 'terminal', status: 'interrupted', pid: 3 }, caps).action, 'restart');
  assert.deepEqual(continuation({ kind: 'terminal', status: 'failed' }, caps), fresh);
  assert.notEqual(continuation({ kind: 'terminal', status: 'failed' }, caps).note.replace(/\.$/, ''), interruptionDetail('failed'), 'the note never repeats the reason shown above it');
});

test('most recent first: reverses the runner order without touching the input', () => {
  const input = Object.freeze(['a', 'b', 'c']);
  assert.deepEqual(orderRecent(input), ['c', 'b', 'a']);
  assert.deepEqual(input, ['a', 'b', 'c']);
  assert.deepEqual(orderRecent([]), []);
});

const memory = () => { const data = new Map<string, string>(); return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } }; };

test('dismissed sessions: per profile key, schemaVersion 1, round trip and continuedAs', () => {
  assert.equal(dismissedKey('/profile'), 'jauria:session-dismissed:/profile');
  assert.equal(dismissedKey(null), null); assert.equal(dismissedKey('x'.repeat(4097)), null);
  const storage = memory();
  let value = withDismissed(new Map(), 'a'); value = withDismissed(value, 'b', 'b2'); value = withDismissed(value, 'a');
  saveDismissed(storage, '/profile', value);
  assert.deepEqual(JSON.parse(storage.data.get('jauria:session-dismissed:/profile')!), { schemaVersion: 1, sessions: [['b', 'b2'], ['a', null]] });
  assert.deepEqual([...readDismissed(storage, '/profile')], [['b', 'b2'], ['a', null]]);
  assert.equal(readDismissed(storage, '/other').size, 0, 'another profile sees nothing');
  saveDismissed(storage, null, value); assert.equal(storage.data.size, 1, 'no key without a profile');
});

test('dismissed sessions: bounded to the most recent entries and validated field by field', () => {
  let value = new Map<string, string | null>();
  for (let i = 0; i < dismissedLimit + 50; i++) value = withDismissed(value, `s${i}`);
  assert.equal(value.size, dismissedLimit);
  assert.equal(value.has('s0'), false); assert.equal(value.has(`s${dismissedLimit + 49}`), true);
  const storage = memory();
  const put = (raw: unknown) => storage.data.set('jauria:session-dismissed:/p', typeof raw === 'string' ? raw : JSON.stringify(raw));
  for (const raw of ['{', 'null', '[]', { schemaVersion: 2, sessions: [['a', null]] }, { schemaVersion: 1 }, { schemaVersion: 1, sessions: 'a' }]) { put(raw); assert.equal(readDismissed(storage, '/p').size, 0, JSON.stringify(raw)); }
  put({ schemaVersion: 1, sessions: [['ok', null], ['', null], [7, null], ['ctl\u0007', null], ['x'.repeat(257), null], ['n', 5], ['m', 'next'], ['short'], 'str', null] });
  assert.deepEqual([...readDismissed(storage, '/p')], [['ok', null], ['m', 'next']]);
  put({ schemaVersion: 1, sessions: Array.from({ length: dismissedLimit + 10 }, (_, i) => [`s${i}`, null]) });
  assert.equal(readDismissed(storage, '/p').size, dismissedLimit);
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  assert.equal(readDismissed(throwing, '/p').size, 0);
  assert.doesNotThrow(() => saveDismissed(throwing, '/p', value));
});

test('no other client source keeps its own list of closed runner states', async () => {
  const files = ['session-picker.ts', 'top-bar.ts', 'workspace.ts', 'main.ts', 'pulso-panel.ts', 'attention.ts', 'command-palette.ts', 'app-commands.ts', 'agent-list.ts'];
  for (const file of files) {
    const source = await readFile(new URL(`../src/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\[\s*'exited'\s*,\s*'stopped'/, `${file} duplicates the closed list`);
    assert.doesNotMatch(source, /\[\s*'exited'\s*,\s*'stopped'\s*,\s*'released'/, file);
    assert.doesNotMatch(source, /\['needs_attention',\s*'failed',\s*'interrupted'\]/, file);
  }
});

test('recovery requires a confirmed exit and a verified provider identity', () => {
  const caps = { nativeResume: true, codex: true };
  const claude = { kind: 'claude', pid: 21, status: 'interrupted' };
  for (const status of ['running', 'starting', 'needs_attention', 'released', 'future']) {
    assert.equal(continuation({ ...claude, status }, caps, 'present').action, 'blocked');
  }
  for (const invalid of [undefined, {}, { provider: 'codex', conversationId: 't' }, { provider: 'claude', conversationId: ' ' }]) {
    assert.equal(claudeIdentity(invalid), 'unverified');
    assert.equal(continuation(claude, caps, claudeIdentity(invalid)).action, 'restart');
  }
  assert.equal(claudeIdentity(null), 'none');
  assert.equal(claudeIdentity({ provider: 'claude', conversationId: 'test' }), 'present');
  const app = { kind: 'codex', transport: 'app-server', status: 'exited', codex: { generation: 3, nativeThreadId: 't' } };
  assert.equal(continuation(app, caps).action, 'check');
  assert.equal(continuation(app, caps, 'none').action, 'restart');
  assert.equal(continuation(app, { nativeResume: true }, 'present').action, 'restart');
  assert.equal(continuation({ ...app, codex: { nativeThreadId: 't' } }, caps, 'present').action, 'restart');
  assert.equal(continuation(app, caps, 'present').action, 'continue');
  assert.match(endCause('failed', { waitResult: { exitCode: 17 } }), /código 17/);
  assert.match(endCause('failed', { exitCode: 8, outputNotRetained: true }), /no quedó guardado.*código 8/);
});

test('Claude retry reuses an uncertain destination, but never retries a confirmed failed row', async () => {
  const attempts = new Map<string, string>();
  let allocations = 0;
  const allocate = () => 'destination-' + ++allocations;
  const ids: string[] = [];
  const run = () => resumeClaude(attempts, 'source', allocate, async id => {
    ids.push(id);
    if (ids.length === 1) throw new Error('lost');
    return { id, status: ids.length === 2 ? 'failed' : 'running' };
  });
  await assert.rejects(run(), /lost/);
  assert.deepEqual(ids, ['destination-1']);
  assert.equal((await run()).status, 'failed');
  assert.equal((await run()).status, 'running');
  assert.deepEqual(ids, ['destination-1', 'destination-1', 'destination-2']);
  assert.equal(attempts.size, 0);
});
