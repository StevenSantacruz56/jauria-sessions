/** WebGL renderer bookkeeping (1.4.3): contexts only for shown terminals, the
 * cap, release on hide/close, the DOM fallbacks and the preference. Synthetic
 * terminals and addons; the real addon is covered by
 * tests/browser/terminal-webgl.test.ts in Chrome and WebKit. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { TerminalRenderers, readTerminalRenderer, rendererStatusText, rendererStorage, saveTerminalRenderer, terminalRendererKey, webgl2Available } from '../src/terminal-renderer.ts';

type FakeCanvas = { lost: boolean; removed: boolean; getContext(kind: string): unknown; remove(): void };
function canvas(): FakeCanvas {
  const c: FakeCanvas = { lost: false, removed: false, remove() { c.removed = true; },
    getContext: kind => kind === 'webgl2' ? { isContextLost: () => c.lost, getExtension: (name: string) => name === 'WEBGL_lose_context' ? { loseContext() { c.lost = true; } } : null } : null };
  return c;
}
function terminal(open = true) {
  const canvases: FakeCanvas[] = [];
  const term: any = { canvases, addons: [] as any[], options: { cursorBlink: true }, element: open ? { querySelectorAll: () => [...canvases] } : undefined,
    loadAddon(addon: any) { term.addons.push(addon); addon.activate(term); } };
  return term;
}
function factory(options: { fail?: boolean } = {}) {
  const made: any[] = [];
  const create = () => {
    const listeners: (() => void)[] = [];
    const addon: any = { disposed: false, canvas: null as FakeCanvas | null,
      activate(term: any) { if (options.fail) throw new Error('WebGL2 not supported null'); addon.canvas = canvas(); term.canvases.push(addon.canvas); addon.term = term; },
      dispose() { addon.disposed = true; if (addon.canvas) addon.term.canvases.splice(addon.term.canvases.indexOf(addon.canvas), 1); },
      onContextLoss(listener: () => void) { listeners.push(listener); return { dispose() { listeners.splice(listeners.indexOf(listener), 1); } }; },
      loseContext() { for (const l of [...listeners]) l(); } };
    made.push(addon); return addon;
  };
  return { made, create };
}
const live = (made: any[]) => made.filter(a => !a.disposed).length;

test('only shown terminals get a context; hiding, closing and the cap release it', () => {
  const { made, create } = factory(); const changes: string[] = [];
  const r = new TerminalRenderers({ create, enabled: true, cap: 2, changed: (n, s) => changes.push(`${n}:${s}`) });
  const terms = Array.from({ length: 4 }, () => terminal());
  r.sync([['a', terms[0]], ['b', terms[1]], ['c', terms[2]]]);
  assert.equal(r.live, 2, 'cap'); assert.ok(r.has('a') && r.has('b') && !r.has('c'));
  r.sync([['c', terms[2]]]);
  assert.equal(r.live, 1); assert.ok(r.has('c'));
  assert.equal(live(made), 1, 'hidden terminals disposed their addon');
  assert.ok(made.slice(0, 2).every(a => a.disposed && a.canvas.lost), 'their WebGL context is lost on release, not left to the collector');
  r.sync([]); assert.equal(r.live, 0); assert.equal(live(made), 0);
  assert.deepEqual(changes.at(-1), '0:webgl');
});

test('opening and closing 50 views never leaves more contexts than the shown ones', () => {
  const { made, create } = factory();
  const r = new TerminalRenderers({ create, enabled: true, cap: 4 });
  for (let i = 0; i < 50; i++) {
    const a = terminal(), b = terminal();
    r.sync([[`v${i}`, a], [`w${i}`, b]]);
    assert.ok(r.live <= 2);
  }
  r.releaseAll();
  assert.equal(r.live, 0); assert.equal(live(made), 0); assert.equal(made.length, 100);
  assert.ok(made.every(a => a.canvas.lost));
});

test('an unopened terminal waits; the same id with a new terminal gets a new context', () => {
  const { made, create } = factory(); const r = new TerminalRenderers({ create, enabled: true });
  r.sync([['a', terminal(false)]]); assert.equal(r.live, 0);
  const first = terminal(), second = terminal();
  r.sync([['a', first]]); r.sync([['a', first]]); assert.equal(made.length, 1, 'no new context while nothing changed');
  r.sync([['a', second]]); assert.equal(made.length, 2); assert.equal(live(made), 1);
});

test('no WebGL2: the addon throws, DOM stays and WebGL is off for this window', () => {
  const { made, create } = factory({ fail: true }); const warnings: string[] = [];
  const r = new TerminalRenderers({ create, enabled: true, warn: text => warnings.push(text) });
  r.sync([['a', terminal()], ['b', terminal()]]);
  assert.equal(r.live, 0); assert.equal(r.state, 'unavailable'); assert.equal(made.length, 1, 'one attempt, not one per terminal');
  r.sync([['c', terminal()]]); assert.equal(made.length, 1);
  assert.equal(warnings.length, 1);
});

test('a lost context goes back to DOM, retries when shown again, and repeated losses turn WebGL off', () => {
  const { made, create } = factory(); const r = new TerminalRenderers({ create, enabled: true, maxLosses: 2 });
  const a = terminal();
  r.sync([['a', a]]); made[0].loseContext();
  assert.equal(r.live, 0); assert.ok(made[0].disposed, 'the addon is disposed: xterm restores the DOM renderer');
  r.sync([['a', a]]); assert.equal(made.length, 1, 'no retry while it stays shown');
  r.sync([]); r.sync([['a', a]]); assert.equal(made.length, 2, 'retry when shown again'); assert.equal(r.live, 1);
  made[1].loseContext(); assert.equal(r.state, 'lost');
  r.sync([]); r.sync([['a', a]]); assert.equal(made.length, 2, 'off for this window'); assert.equal(r.live, 0);
});

test('the preference turns WebGL off and on at once', () => {
  const { made, create } = factory(); const r = new TerminalRenderers({ create, enabled: false });
  const a = terminal();
  r.sync([['a', a]]); assert.equal(r.live, 0); assert.equal(r.state, 'off');
  r.setEnabled(true); r.sync([['a', a]]); assert.equal(r.live, 1);
  r.setEnabled(false); assert.equal(r.live, 0); assert.ok(made[0].disposed && made[0].canvas.lost);
});

test('renderer preference: WebGL by default, «dom» only when saved', () => {
  const values = new Map<string, string>();
  const storage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); }, removeItem: (k: string) => { values.delete(k); } };
  assert.equal(readTerminalRenderer(storage), 'webgl');
  saveTerminalRenderer(storage, 'dom'); assert.equal(values.get(terminalRendererKey), 'dom'); assert.equal(readTerminalRenderer(storage), 'dom');
  saveTerminalRenderer(storage, 'webgl'); assert.equal(values.has(terminalRendererKey), false);
  values.set(terminalRendererKey, 'other'); assert.equal(readTerminalRenderer(storage), 'webgl');
  assert.equal(readTerminalRenderer({ getItem: () => { throw new Error('denied'); } }), 'webgl');
});

test('A1: releasing an addon stops its cursor blink before dispose and restores the preference', () => {
  const term = terminal(); let stoppedAtDispose = false;
  const addon: any = { activate() {}, onContextLoss: () => ({ dispose() {} }), dispose() { stoppedAtDispose = !term.options.cursorBlink; } };
  const r = new TerminalRenderers({ create: () => addon, enabled: true });
  r.sync([['a', term]]); r.release('a');
  assert.equal(stoppedAtDispose, true);
  assert.equal(term.options.cursorBlink, true);
});

test('A2: every effective switch reports the affected terminal, including loss and global disable', () => {
  const { made, create } = factory(); const changed: string[] = [];
  const r = new TerminalRenderers({ create, enabled: true, rendererChanged: id => changed.push(id) });
  const a = terminal(), b = terminal(); r.sync([['a', a], ['b', b]]);
  assert.deepEqual(changed, ['a', 'b']);
  made[0].loseContext(); assert.deepEqual(changed, ['a', 'b', 'a']);
  r.setEnabled(false); assert.deepEqual(changed, ['a', 'b', 'a', 'b']);
});

test('M2: no WebGL2 is rejected before an addon can register listeners; probe context is released', () => {
  let createCalls = 0, released = 0;
  const missing = new TerminalRenderers({ create: () => { createCalls++; return factory().create(); }, enabled: true, available: () => webgl2Available({ createElement: () => ({ getContext: () => null }) } as any) });
  missing.sync([['a', terminal()]]); assert.equal(createCalls, 0); assert.equal(missing.state, 'unavailable');
  assert.equal(webgl2Available({ createElement: () => ({ getContext: () => ({ getExtension: () => ({ loseContext: () => released++ }) }) }) } as any), true);
  assert.equal(released, 1);
});

test('M3: failure in the second panel releases the first before sync returns', () => {
  const { made, create } = factory(); let attempts = 0;
  const r = new TerminalRenderers({ create, available: () => ++attempts === 1, enabled: true });
  r.sync([['a', terminal()], ['b', terminal()]]);
  assert.equal(r.state, 'unavailable'); assert.equal(r.live, 0);
  assert.equal(made[0].disposed, true); assert.equal(made[0].canvas.lost, true);
});

test('M4: a throwing localStorage getter leaves the renderer usable', () => {
  const storage = rendererStorage(() => { throw new DOMException('denied', 'SecurityError'); });
  assert.equal(storage, undefined); assert.equal(readTerminalRenderer(storage), 'webgl');
  assert.doesNotThrow(() => saveTerminalRenderer(storage, 'dom'));
});

test('B2: status text reflects the effective renderer after a failed WebGL activation', () => {
  assert.equal(rendererStatusText('webgl', 'unavailable'), 'Dibujo del terminal: compatible (DOM).');
  assert.equal(rendererStatusText('webgl', 'lost'), 'Dibujo del terminal: compatible (DOM).');
  assert.equal(rendererStatusText('webgl', 'webgl'), 'Dibujo del terminal: acelerado (WebGL).');
});
