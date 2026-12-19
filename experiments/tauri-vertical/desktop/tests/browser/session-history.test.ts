import { installOrchestration } from './orchestration-fixture.ts';
/** Live sessions first (1.4.1). With a runner that announces
 * sessionEventsVersion, connecting follows the open sessions at once and reads
 * the saved history of each session on its own (`session_events`): a closed
 * session is read only when it is shown, and gets no terminal before that. A
 * live session with an archived beginning shows that beginning and then its
 * live output, once each. A runner without the capability keeps the global
 * replay. Counts runner round trips, never milliseconds.
 * Synthetic Tauri boundary; real shell and xterm. From desktop:
 * node --test tests/browser/session-history.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, webkit, type Page } from 'playwright';
import { createServer } from 'vite';
import { useDomRenderer } from './workbench-fixture.ts';

const server = await createServer({ configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
await server.listen();
const url = server.resolvedUrls!.local[0];

/** `extra` (1.4.1): closed sessions without saved output (one over the local limit) and one whose ring this runner already dropped. */
/** `rolled` (1.4.1): a closed session whose oldest output the runner's rolling trim dropped. */
/** `tail` (1.4.4): the runner announces sessionTailVersion 1 and answers session_tail_start for `bulk` and `framed`. */
/** `rows` (1.4.4): a closed framed session of that many stored rows, several frames each (a Claude Code tail of 4 MiB has 1,000–3,500), with other sessions' rows after it. */
type Options = { lazy: boolean; bulk: number; holdLegacy?: boolean; holdPrior?: boolean; extra?: boolean; codex?: boolean; fails?: Record<string, number>; purgeRuns?: boolean; rolled?: boolean; tail?: boolean; rows?: number };

async function install(page: Page, options: Options) {
  await installOrchestration(page, { messagingVersion: 1, uiVersion: 1 });
  await page.addInitScript(options => {
    const w = window as any;
    const generation = 'g1';
    const b64 = (text: string) => btoa(text);
    const frames = (gen: string, list: any[]) => JSON.stringify({ method: 'jauria/terminalFrames', params: { generation: gen, frames: list } });
    const events: any[] = [];
    const push = (sessionId: string, kind: string, data: string) => events.push({ seq: events.length + 1, sessionId, kind, data });
    // Archived beginning of a live session: frames 1..9; its ring starts at 10.
    const priorArchive = [{ index: 1, kind: 'resize', data: { rows: 24, cols: 80 } }];
    for (let i = 1; i <= 8; i++) priorArchive.push({ index: i + 1, kind: 'output', data: b64(`PREV-${i}\r\n`) } as any);
    push('prior', 'provider', frames(generation, priorArchive));
    for (let i = 1; i <= 9; i++) push('old-output', 'output', b64(`OLD-${i}\r\n`));
    push('old-output', 'state', JSON.stringify({ status: 'exited', detail: { exitCode: 0 } }));
    push('old-frames', 'provider', frames('g0', [{ index: 1, kind: 'resize', data: { rows: 24, cols: 80 } }, ...[1, 2, 3, 4].map(i => ({ index: i + 1, kind: 'output', data: b64(`OLDF-${i}\r\n`) }))]));
    for (let i = 1; i <= 5; i++) push('legacy-live', 'output', b64(`LEG-${i}\r\n`));
    for (let i = 0; i < options.bulk; i++) push('bulk', 'output', b64(`BULK-${i}\r\n`));
    if (options.purgeRuns) {
      // A purged session interleaved with others: one marker per run of adjacent rows (1.4.1 incident: 591).
      const marker = (reason: string) => JSON.stringify({ firstSeq: 1, lastSeq: 1, reason });
      for (let i = 0; i < 40; i++) { push('runs', 'purged', marker('explicit_history_purge')); push('bulk', 'output', b64(`OTHER-${i}\r\n`)); if (i === 20) push('runs', 'state', JSON.stringify({ id: 'runs', status: 'exited', rows: 24, cols: 80 })); }
      push('runs', 'output', b64('RUNS-MID\r\n'));
      for (let i = 0; i < 3; i++) push('runs', 'purged', marker('explicit_history_purge'));
      for (let i = 0; i < 5; i++) push('runs', 'purged', marker('automatic_history_purge'));
    }
    if (options.rolled) {
      // Interleaved with another session. The runner's session_events answers the run of rolling markers
      // as ONE synthetic marker spanning the other session's rows (firstSeq of the first, seq of the last).
      const start = events.length + 1;
      for (let i = 0; i < 30; i++) push('bulk', 'output', b64(`BETWEEN-${i}\r\n`));
      push('rolled', 'purged', JSON.stringify({ firstSeq: start, lastSeq: events.length + 1, reason: 'session_rolling_history_trim' }));
      push('rolled', 'provider', frames('g0', [50, 51, 52].map((index, i) => ({ index, kind: 'output', data: b64(`ROLLED-${i + 1}\r\n`) }))));
      push('rolled', 'state', JSON.stringify({ id: 'rolled', status: 'exited', rows: 24, cols: 120 }));
    }
    if (options.tail) {
      // A framed closed session in three stored rows: frames 1-2, 3-4, 5. Its tail starts after the first row.
      push('framed', 'provider', frames('g0', [{ index: 1, kind: 'resize', data: { rows: 24, cols: 80 } }, { index: 2, kind: 'output', data: b64('FRAMED-2\r\n') }]));
      push('framed', 'provider', frames('g0', [3, 4].map(index => ({ index, kind: 'output', data: b64(`FRAMED-${index}\r\n`) }))));
      push('framed', 'provider', frames('g0', [{ index: 5, kind: 'output', data: b64('FRAMED-5\r\n') }]));
    }
    if (options.rows) {
      // Six output frames per row; a resize at the middle row and a terminal query (DSR) in it.
      let index = 1;
      push('rows', 'provider', frames('g0', [{ index: index++, kind: 'resize', data: { rows: 24, cols: 80 } }]));
      const pad = '·'.repeat(150);
      for (let r = 0; r < options.rows; r++) {
        const list: any[] = [];
        if (r === options.rows >> 1) list.push({ index: index++, kind: 'resize', data: { rows: 24, cols: 100 } }, { index: index++, kind: 'output', data: b64('\x1b[6n') });
        for (let f = 0; f < 6; f++) list.push({ index: index++, kind: 'output', data: b64(`ROW-${r}-${f} ${pad}\r\n`) });
        push('rows', 'provider', frames('g0', list));
      }
      push('rows', 'state', JSON.stringify({ id: 'rows', status: 'exited', rows: 24, cols: 100 }));
      // Newer rows of other sessions: the runner's lastSeq is far past this session's last row.
      for (let i = 0; i < options.rows; i++) push('bulk', 'output', b64(`AFTER-${i}\r\n`));
    }
    if (options.extra) {
      push('empty', 'state', JSON.stringify({ id: 'empty', status: 'exited' }));
      push('evicted', 'provider', frames(generation, [{ index: 1, kind: 'resize', data: { rows: 24, cols: 80 } }, ...[1, 2, 3].map(i => ({ index: i + 1, kind: 'output', data: b64(`EVICTED-${i}\r\n`) }))]));
    }
    const ring: Record<string, { first: number; frames: any[]; durable: number }> = {
      prior: { first: 10, durable: 9, frames: [1, 2, 3].map(i => ({ index: 9 + i, kind: 'output', data: b64(`NOW-${i}\r\n`) })) },
      live: { first: 1, durable: 0, frames: [{ index: 1, kind: 'resize', data: { rows: 24, cols: 80 } }, { index: 2, kind: 'output', data: b64('LIVE-A\r\n') }] },
    };
    let priorClosed = false;
    if (options.holdPrior) {
      // Two more pages in the gap, one character per stored row.
      for (let i = 0; i < 128; i++) push('prior', 'provider', frames(generation, [
        { index: 10 + i, kind: 'output', data: b64(String(i % 10) + (i % 64 === 63 ? '\r\n' : '')) },
      ]));
      ring.prior.first += 128; ring.prior.durable += 128;
      for (const frame of ring.prior.frames) frame.index += 128;
    }
    const history = (id: string) => { const r = ring[id]; const last = r.frames.at(-1).index; return { state: 'recording', durableFrame: r.durable, lastFrame: last }; };
    const base = { kind: 'terminal', transport: 'pty', cwd: '/synthetic', rows: 24, cols: 80 };
    const sessions = () => [
      { ...base, id: 'prior', title: 'Previa', status: priorClosed ? 'exited' : 'running', terminalStream: { generation, history: history('prior') } },
      { ...base, id: 'live', title: 'Viva', status: 'running', terminalStream: { generation, history: history('live') } },
      { ...base, id: 'legacy-live', title: 'Antigua viva', status: 'running' },
      { ...base, id: 'old-output', title: 'Formato antiguo', status: 'exited' },
      { ...base, id: 'old-frames', title: 'Marcos guardados', status: 'exited', detail: { terminalStream: { generation: 'g0', history: { state: 'complete', durableFrame: 5, lastFrame: 5 } } } },
      { ...base, id: 'bulk', title: 'Grande', status: 'exited' },
      ...(options.purgeRuns ? [{ ...base, id: 'runs', title: 'Purgada a tramos', status: 'exited' }] : []),
      ...(options.rows ? [{ ...base, id: 'rows', title: 'Muchas filas', status: 'exited', cols: 100, terminalStream: { generation: 'g0', history: { state: 'complete', durableFrame: 6 * options.rows + 3, lastFrame: 6 * options.rows + 3 } } }] : []),
      ...(options.tail ? [{ ...base, id: 'framed', title: 'Con cola', status: 'exited', terminalStream: { generation: 'g0', history: { state: 'complete', durableFrame: 5, lastFrame: 5 } } }] : []),
      ...(options.rolled ? [{ ...base, id: 'rolled', title: 'Rodante', status: 'exited', cols: 120, terminalStream: { generation: 'g0', history: { state: 'incomplete', reason: 'session_rolling', retainedFromFrame: 50, durableFrame: 52, lastFrame: 52 } } }] : []),
      ...(options.extra ? [
        { ...base, id: 'empty', title: 'Sin salida', status: 'exited' },
        { ...base, id: 'full', title: 'Historial lleno', status: 'exited', terminalStream: { generation: 'g0', history: { state: 'limited', reason: 'session_quota', durableFrame: 0, lastFrame: 0 } } },
        // Ended in this runner generation; its in-memory ring is gone, so terminal_live answers archivedOnly.
        { ...base, id: 'evicted', title: 'Expulsada', status: 'exited', terminalStream: { generation, history: { state: 'complete', durableFrame: 4, lastFrame: 4 } } },
      ] : []),
      // A live structured Codex conversation: its history comes only from the archive.
      ...(options.codex ? [{ ...base, id: 'chat', title: 'Conversación', kind: 'codex', transport: 'app-server', status: 'running', codex: { generation: 1, status: 'idle', nativeThreadId: 'synthetic' } }] : []),
    ];
    const status = () => structuredClone({ ...(window as any).orchestrationFixture.status(), pid: 5, generation, terminalStreamVersion: 1, normalTerminalVersion: 1, ...(options.lazy ? { sessionEventsVersion: 1 } : {}), ...(options.tail || options.rows ? { sessionTailVersion: 1 } : {}), sessions: sessions(), lastSeq: events.length });
    const calls: any[] = []; const inputs: any[] = [];
    let firstLive: number | null = null; let tick = 0; let release: (() => void) | null = null;
    const page = (list: any[], after: number, limit: number) => {
      const rest = list.filter(e => e.seq > after); const slice = rest.slice(0, limit);
      return { events: slice, lastSeq: slice.length ? slice.at(-1).seq : after, hasMore: rest.length > slice.length };
    };
    let legacyGate: ((fail: boolean) => void) | null = null;
    w.archiveFixture = { closePrior() { priorClosed = true; }, calls, inputs, events, get firstLive() { return firstLive; }, holdBulk: false, holdEmpty: false, failEmpty: false, legacyFails: false, emptyMore: '', unknown: '',
      /** session_events of these ids fail like a bridge timeout: `fails[id]` times (Infinity: always). */
      fails: { ...(options.fails ?? {}) } as Record<string, number>, release() { release?.(); release = null; },
      get legacyWaiting() { return !!legacyGate; }, failLegacy() { w.archiveFixture.legacyFails = true; legacyGate?.(true); legacyGate = null; },
      out(id: string, text: string) { push(id, 'output', b64(text)); },
      purge(id: string) {
        const own = events.filter(e => e.sessionId === id && e.kind !== 'state'); if (!own.length) return;
        const last = own.at(-1); for (const e of own.slice(0, -1)) events.splice(events.indexOf(e), 1);
        last.kind = 'purged'; last.data = JSON.stringify({ firstSeq: own[0].seq, lastSeq: last.seq, reason: 'explicit_history_purge' });
      } };
    w.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'main' } }, async invoke(cmd: string, a: any) {
      if (cmd === 'connect_runner') return { dataDir: '/synthetic-history', socket: '/synthetic.sock', status: status(), smoke: false };
      if (cmd === 'probe_tools') return [];
      if (cmd === 'claude_folder_trust') return 'trusted';
      if (cmd === 'record_ui_evidence') return;
      if (cmd.startsWith('plugin:')) return cmd === 'plugin:event|listen' ? 1 : cmd === 'plugin:notification|is_permission_granted' ? false : undefined;
      if (cmd === 'confirm_history') { calls.push({ op: a.op, args: a.args }); w.archiveFixture.purge(a.args.id); return { ok: true }; }
      if (cmd !== 'runner_request') throw new Error(`Unexpected invoke ${cmd}`);
      const orchestrationReply = (window as any).orchestrationFixture.rpc(a, status);
      if (orchestrationReply) return orchestrationReply;
      calls.push({ op: a.op, args: structuredClone(a.args) });
      const args = a.args;
      if (a.op === 'status') return { ok: true, result: status() };
      if (a.op === 'telemetry') return { ok: true, result: {} };
      if (a.op === 'events') {
        // The live session keeps printing while the window reads.
        const live = ring.live; live.frames.push({ index: live.frames.at(-1).index + 1, kind: 'output', data: b64(`TICK-${++tick}\r\n`) });
        return { ok: true, result: page(events, args.after, Math.min(args.limit, 256)) };
      }
      if (a.op === 'session_events') {
        if (!sessions().some(s => s.id === args.id) || w.archiveFixture.unknown === args.id) return { ok: false, error: 'Unknown session' };
        // A broken runner (B3a): an empty page that says there is more.
        if (w.archiveFixture.emptyMore === args.id) return { ok: true, result: { events: [], lastSeq: 0, hasMore: true } };
        if (args.id === 'prior' && options.holdPrior) {
          if (args.after > 0) await new Promise<void>(resolve => { release = resolve; });
          return { ok: true, result: page(events.filter(e => e.sessionId === 'prior'), args.after, args.after ? 64 : 1) };
        }
        if (args.id === 'bulk' && w.archiveFixture.holdBulk && args.after > 0) await new Promise<void>(resolve => { release = resolve; });
        if (args.id === 'rows' && w.archiveFixture.holdRows && args.after > 0) await new Promise<void>(resolve => { release = resolve; });
        if (args.id === 'empty' && w.archiveFixture.holdEmpty) await new Promise<void>(resolve => { release = resolve; });
        if (args.id === 'empty' && w.archiveFixture.failEmpty) return { ok: false, error: 'Fallo sintético de lectura' };
        if (args.id === 'legacy-live' && options.holdLegacy && (w.archiveFixture.legacyFails || await new Promise<boolean>(resolve => { legacyGate = resolve; }))) return { ok: false, error: 'Fallo sintético de lectura' };
        if ((w.archiveFixture.fails[args.id] ?? 0) > 0) { w.archiveFixture.fails[args.id]--; throw new Error('Runner no respondió a tiempo'); }
        return { ok: true, result: page(events.filter(e => e.sessionId === args.id), args.after, Math.min(args.limit, 256)) };
      }
      if (a.op === 'session_tail_start' && args.id === 'rows') {
        // Everything fits in the tail: nothing left out, and the session's own size.
        const own = events.filter(e => e.sessionId === 'rows' && (e.kind === 'output' || e.kind === 'provider'));
        return { ok: true, result: { after: 0, skippedFrames: 0, skippedBytes: 0, totalBytes: own.reduce((n, e) => n + e.data.length, 0) } };
      }
      if (a.op === 'session_tail_start') {
        if (!options.tail) return { ok: false, error: 'Unexpected synthetic RPC session_tail_start' };
        const own = events.filter(e => e.sessionId === args.id);
        // bulk: the last 100 rows weigh the asked size; framed: everything after its first row.
        const keep = args.id === 'bulk' ? 100 : args.id === 'framed' ? own.length - 1 : own.length;
        const cut = own.length - keep;
        return { ok: true, result: { after: cut > 0 ? own[cut - 1].seq : 0, skippedFrames: cut, skippedBytes: cut > 0 ? (args.id === 'bulk' ? 5 * 1024 * 1024 : 2048) : 0, totalBytes: 6 * 1024 * 1024 } };
      }
      if (a.op === 'terminal_live' && args.id === 'evicted') return { ok: true, result: { archivedOnly: true, sessionId: 'evicted', generation } };
      if (a.op === 'terminal_live') {
        const r = ring[args.id]; const session = sessions().find(s => s.id === args.id);
        const list = r.frames.filter(f => f.index > args.after).slice(0, args.limit);
        const last = r.frames.at(-1).index;
        if (firstLive === null && list.some(f => f.kind === 'output')) firstLive = calls.length;
        return { ok: true, result: structuredClone({ generation, frames: list, gap: args.after + 1 < r.first ? { firstFrame: args.after + 1, lastFrame: r.first - 1 } : null,
          firstFrame: r.first, lastFrame: last, durableFrame: r.durable, hasMore: list.length > 0 && list.at(-1).index < last, session, history: history(args.id) }) };
      }
      if (a.op === 'resize') return { ok: true, result: { rows: args.rows, cols: args.cols } };
      if (a.op === 'input') { inputs.push(args); return { ok: true, result: {} }; }
      if (a.op === 'codex_state') return { ok: true, result: { sessionId: args.id, generation: 1, status: 'idle', nativeThreadId: 'synthetic', acceptingTurns: true, connectionStatus: 'running', hasNativeTurns: true, turns: [], pendingRequestCount: 0, requests: [] } };
      if (a.op === 'codex_turn') { inputs.push({ id: args.id, turn: args.prompt }); return { ok: true, result: { sessionId: args.id, turnId: args.turnId, attemptId: args.attemptId, generation: 1, shouldSend: false, delivery: 'queued_once' } }; }
      return { ok: false, error: `Unexpected synthetic RPC ${a.op}` };
    }, transformCallback() { return 1; }, unregisterCallback() {} };
  }, options);
}

const calls = (page: Page) => page.evaluate(() => (window as any).archiveFixture.calls as { op: string; args: any }[]);
const paneText = (page: Page) => page.evaluate(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent ?? '');
const historyText = (page: Page) => page.evaluate(() => document.querySelector('#history-terminal .xterm-rows')?.textContent ?? '');
const opened = (page: Page) => page.evaluate(() => Number((document.querySelector('#workbench') as HTMLElement).dataset.terminalsOpened ?? 0));
const count = (text: string, needle: string) => text.split(needle).length - 1;

async function openHistory(page: Page, id: string) {
  await page.locator('button[data-filter="closed"]').click();
  await page.locator(`#session-list .session-item[data-session-id="${id}"]`).click();
  await page.locator('#history-view').waitFor();
}

try {
  for (const engine of [chromium, webkit]) {
    await test(`${engine.name()}: live sessions first`, async t => {
      const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {});
      t.after(() => browser.close());
      async function open(options: Options) {
        const page = await browser.newPage({ viewport: { width: 1220, height: 800 } }); t.after(() => page.close());
        await useDomRenderer(page); // reads `.xterm-rows`
        await install(page, options); await page.goto(url);
        await page.waitForFunction(() => document.querySelector('#connection-state')?.textContent === 'Conectado');
        await page.waitForFunction(() => (window as any).archiveFixture.firstLive !== null, undefined, { timeout: 20000 });
        return page;
      }
      const measured: Record<string, number> = {};

      await t.test('the first live output needs the same few round trips whatever the size of the closed history', async () => {
        for (const bulk of [30, 3000]) {
          const page = await open({ lazy: true, bulk });
          measured[`lazy-${bulk}`] = await page.evaluate(() => (window as any).archiveFixture.firstLive);
          const before = (await calls(page)).slice(0, measured[`lazy-${bulk}`]);
          const total = await page.evaluate(() => (window as any).archiveFixture.events.length);
          assert.ok(before.filter(c => c.op === 'events').every(c => c.args.after >= total - 0), 'the global cursor starts at the end of the stored history');
          assert.ok(before.every(c => c.op !== 'session_events' || c.args.id === 'prior' || c.args.id === 'legacy-live'), 'no closed session is read before live output');
          assert.ok(measured[`lazy-${bulk}`] <= 8, `round trips before live output: ${measured[`lazy-${bulk}`]}`);
          await page.close();
        }
        assert.ok(Math.abs(measured['lazy-30'] - measured['lazy-3000']) <= 1, JSON.stringify(measured));
      });

      await t.test('without sessionEventsVersion the global replay comes first, as in 1.4.0', async () => {
        const page = await open({ lazy: false, bulk: 3000 });
        measured.legacy = await page.evaluate(() => (window as any).archiveFixture.firstLive);
        assert.ok(measured.legacy > 3000 / 64, `legacy round trips: ${measured.legacy}`);
        assert.equal((await calls(page)).filter(c => c.op === 'session_events').length, 0);
        assert.equal(await opened(page), 6, 'every listed session gets its terminal at connect');
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent?.includes('NOW-3'));
        const text = await paneText(page);
        assert.ok(text.indexOf('PREV-8') < text.indexOf('NOW-1'), text);
        await openHistory(page, 'old-output');
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('OLD-9'));
        t.diagnostic(`round trips until the first live output: ${JSON.stringify(measured)}`);
      });

      await t.test('closed sessions get no terminal and no read until they are shown; old and framed formats read in full', async () => {
        const page = await open({ lazy: true, bulk: 3000 });
        await page.waitForFunction(() => (window as any).archiveFixture.calls.filter((c: any) => c.op === 'status').length >= 3, undefined, { timeout: 10000 });
        assert.equal(await opened(page), 3, 'only the live sessions have a terminal');
        assert.deepEqual([...new Set((await calls(page)).filter(c => c.op === 'session_events').map(c => c.args.id))].sort(), ['legacy-live', 'prior']);
        await openHistory(page, 'old-output');
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('OLD-9'));
        const old = await historyText(page);
        for (let i = 1; i <= 9; i++) assert.equal(count(old, `OLD-${i}`), 1, old);
        assert.equal(await opened(page), 4);
        await page.locator('#history-back').click();
        await openHistory(page, 'old-frames');
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('OLDF-4'));
        assert.match(await historyText(page), /OLDF-1.*OLDF-2.*OLDF-3.*OLDF-4/);
        assert.deepEqual(await page.evaluate(() => (window as any).archiveFixture.inputs), [], 'reading history sends nothing to any session');
      });

      const cover = (page: Page) => page.evaluate(() => { const n = document.querySelector('#history-terminal .history-cover') as HTMLElement | null; return n ? n.textContent : null; });
      const atBottom = (page: Page) => page.evaluate(() => { const v = document.querySelector('#history-terminal .xterm-viewport') as HTMLElement; return v.scrollTop + v.clientHeight >= v.scrollHeight - 1; });

      await t.test('1.4.4: a large closed session opens on its last line: covered while read underneath, then shown in one go', async () => {
        const page = await open({ lazy: true, bulk: 3000 });
        await page.evaluate(() => { (window as any).archiveFixture.holdBulk = true; });
        await openHistory(page, 'bulk');
        await page.waitForFunction(() => /Cargando historial/.test(document.querySelector('#history-terminal .history-cover')?.textContent ?? ''));
        // Covered, not hidden: the terminal keeps its box (geometry and fit) under the cover.
        const box = await page.locator('#history-terminal .xterm').evaluate(n => { const r = n.getBoundingClientRect(); return { w: r.width > 100, h: r.height > 100, display: getComputedStyle(n.parentElement!).display }; });
        assert.deepEqual(box, { w: true, h: true, display: 'block' });
        const coverBox = await page.locator('#history-terminal .history-cover').evaluate(n => { const c = n.getBoundingClientRect(); const t = n.parentElement!.getBoundingClientRect(); return c.width >= t.width - 1 && c.height >= t.height - 1 && getComputedStyle(n).backgroundColor !== 'rgba(0, 0, 0, 0)'; });
        assert.equal(coverBox, true, 'opaque and over the whole terminal');
        assert.equal(await page.locator('#connection-state').textContent(), 'Conectado');
        await page.evaluate(() => { const h = (window as any).archiveFixture; h.holdBulk = false; h.release(); });
        await page.waitForFunction(() => !document.querySelector('#history-terminal .history-cover'), undefined, { timeout: 20000 });
        assert.match(await historyText(page), /BULK-2999/);
        assert.equal(await atBottom(page), true, 'the viewport is at the last line');
        const reads = (await calls(page)).filter(c => c.op === 'session_events' && c.args.id === 'bulk');
        assert.ok(reads.every(c => c.args.limit <= 256), 'pages within the 256 limit');
        assert.equal((await calls(page)).filter(c => c.op === 'session_tail_start').length, 0, 'a runner without sessionTailVersion reads everything');
      });

      await t.test('1.4.4: «Mostrar ahora» after 3 s shows the read as it goes', async () => {
        const page = await open({ lazy: true, bulk: 3000 });
        await page.evaluate(() => { (window as any).archiveFixture.holdBulk = true; });
        await openHistory(page, 'bulk');
        await page.locator('#history-terminal .history-cover').waitFor();
        assert.equal(await page.locator('#history-terminal .history-cover-show').isHidden(), true, 'not before 3 s');
        await page.locator('#history-terminal .history-cover-show').waitFor({ state: 'visible', timeout: 6000 });
        await page.locator('#history-terminal .history-cover-show').click();
        assert.equal(await cover(page), null);
        await page.evaluate(() => { const h = (window as any).archiveFixture; h.holdBulk = false; h.release(); });
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('BULK-2999'), undefined, { timeout: 20000 });
        assert.equal(await cover(page), null);
      });

      await t.test('1.4.4: changing session in the middle of a read keeps each read and each cover with its own session', async () => {
        const page = await open({ lazy: true, bulk: 3000 });
        await page.evaluate(() => { (window as any).archiveFixture.holdBulk = true; });
        await openHistory(page, 'bulk');
        await page.locator('#history-terminal .history-cover').waitFor();
        await page.locator('#history-back').click();
        await openHistory(page, 'old-output');
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('OLD-9'));
        await page.waitForFunction(() => !document.querySelector('#history-terminal .history-cover'));
        assert.doesNotMatch(await historyText(page), /BULK/);
        await page.evaluate(() => { const h = (window as any).archiveFixture; h.holdBulk = false; h.release(); });
        await page.locator('#history-back').click();
        await openHistory(page, 'bulk');
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('BULK-2999'), undefined, { timeout: 20000 });
        await page.waitForFunction(() => !document.querySelector('#history-terminal .history-cover'));
        const bottom = await page.waitForFunction(() => { const v = document.querySelector('#history-terminal .xterm-viewport') as HTMLElement; return v.scrollTop + v.clientHeight >= v.scrollHeight - 1; }, undefined, { timeout: 3000 }).then(() => true, async () => page.evaluate(() => { const v = document.querySelector('#history-terminal .xterm-viewport') as HTMLElement; return `${v.scrollTop} ${v.clientHeight} ${v.scrollHeight}`; }));
        assert.equal(bottom, true, 'read finished while another session was shown: it still opens at its last line');
        const text = await historyText(page);
        assert.doesNotMatch(text, /OLD-/);
      });

      await t.test('1.4.4: with sessionTailVersion the window replays the last part, says what it left out, and «Cargar todo» brings it', async () => {
        const page = await open({ lazy: true, bulk: 3000, tail: true });
        await openHistory(page, 'bulk');
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('BULK-2999'), undefined, { timeout: 20000 });
        await page.waitForFunction(() => !document.querySelector('#history-terminal .history-cover'));
        const tail = (await calls(page)).filter(c => c.op === 'session_tail_start');
        assert.deepEqual(tail.map(c => c.args), [{ id: 'bulk', maxBytes: 4 * 1024 * 1024 }]);
        const first = (await calls(page)).find(c => c.op === 'session_events' && c.args.id === 'bulk')!;
        const cut = await page.evaluate(() => (window as any).archiveFixture.events.filter((e: any) => e.sessionId === 'bulk').at(-101).seq);
        assert.equal(first.args.after, cut, 'read from the cursor the runner gave');
        assert.match(await page.locator('#history-omitted').innerText(), /se omitieron 5 MiB/);
        const search = async (needle: string) => { await page.locator('#history-search').fill(needle); await page.keyboard.press('Enter'); return page.locator('#history-search-count').textContent(); };
        assert.match(await search('Salida anterior omitida: 5 MiB · Cargar todo') ?? '', /^1 de 1/);
        assert.match(await search('BULK-0') ?? '', /Sin coincidencias/);
        assert.match(await search('BULK-2900') ?? '', /^1 de 1/);
        await page.locator('#history-load-all').click();
        await page.waitForFunction(() => (document.querySelector('#history-omitted') as HTMLElement).hidden);
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('BULK-2999') && !document.querySelector('#history-terminal .history-cover'), undefined, { timeout: 20000 });
        assert.match(await search('BULK-0') ?? '', /^1 de 1/);
        assert.match(await search('BULK-2999') ?? '', /^1 de 1/, 'painted once');
        assert.match(await search('Salida anterior omitida') ?? '', /Sin coincidencias/);
        assert.equal((await calls(page)).filter(c => c.op === 'session_tail_start').length, 1, '«Cargar todo» reads from the first row');
        assert.deepEqual(await page.evaluate(() => (window as any).archiveFixture.inputs), []);
      });

      await t.test('1.4.4: a framed tail starts at a later frame without a hole or a desynchronized view', async () => {
        const page = await open({ lazy: true, bulk: 30, tail: true });
        await openHistory(page, 'framed');
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('FRAMED-5'), undefined, { timeout: 10000 });
        const text = await historyText(page);
        assert.match(text, /\[Salida anterior omitida: < 0,1 MiB · Cargar todo\].*FRAMED-3.*FRAMED-4.*FRAMED-5/);
        assert.doesNotMatch(text, /FRAMED-2|Falta aquí un tramo/);
        const notice = await page.locator('#notice').isVisible() ? await page.locator('#notice-text').textContent() : '';
        assert.doesNotMatch(notice ?? '', /desincronizada|incompleto/, notice ?? '');
        assert.doesNotMatch(await page.locator('#history-state').textContent() ?? '', /incompleto/);
      });

      await t.test('1.4.4: a PTY that closes mid-read covers and batches the remaining gap pages', async () => {
        const page = await open({ lazy: true, bulk: 0, holdPrior: true });
        const waitPage = (n: number) => page.waitForFunction(n => (window as any).archiveFixture.calls.filter(
          (c: any) => c.op === 'session_events' && c.args.id === 'prior').length === n, n);
        await waitPage(2);
        // The first live PTY opens in pane 1. Exiting keeps it there while the gap read is pending.
        const pane = page.locator('.pane:nth-child(1)');
        assert.equal(await pane.locator('#session-0').getAttribute('data-session-id'), 'prior');
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent?.includes('PREV-8'));
        assert.equal(await pane.locator('.history-cover').count(), 0);
        await page.evaluate(() => (window as any).archiveFixture.closePrior());
        await pane.locator('.history-banner').filter({ hasText: 'Terminada · solo lectura' }).waitFor();
        await page.evaluate(() => {
          const w = window as any, original = w.setTimeout;
          w.zeroTimers = 0;
          w.setTimeout = (fn: any, ms?: number, ...rest: any[]) => { if (!ms) w.zeroTimers++; return original(fn, ms, ...rest); };
          w.archiveFixture.release();
        });
        await waitPage(3);
        const turns = await page.evaluate(() => (window as any).zeroTimers);
        assert.match(await pane.evaluate(el => el.querySelector('.history-cover')?.textContent ?? ''), /Cargando historial…/, `cover after page two (timer turns: ${turns})`);
        assert.ok(turns < 32, `timer turns for 64 rows: ${turns}`);
        await page.evaluate(() => { (window as any).zeroTimers = 0; (window as any).archiveFixture.release(); });
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent?.includes('NOW-3') && !document.querySelector('.pane:nth-child(1) .history-cover'));
        const lastTurns = await page.evaluate(() => (window as any).zeroTimers);
        assert.ok(lastTurns < 32, `timer turns for the last 64 rows: ${lastTurns}`);
        const digits = Array.from({ length: 128 }, (_, i) => i % 10).join('');
        assert.equal((await paneText(page)).replace(/\s/g, ''), 'PREV-1PREV-2PREV-3PREV-4PREV-5PREV-6PREV-7PREV-8' + digits + 'NOW-1NOW-2NOW-3');
      });

      await t.test('1.4.4: a closed session of thousands of stored rows waits for the parser once per page, not once per row; «N %» is its own', async () => {
        const rows = 2000;
        const page = await open({ lazy: true, bulk: 30, rows });
        // Each wait for xterm is a timer turn (clamped to about 4 ms, far more in a hidden window): count them.
        await page.evaluate(() => { const w = window as any; const original = w.setTimeout; w.zeroTimers = 0; w.setTimeout = (fn: any, ms?: number, ...rest: any[]) => { if (!ms) w.zeroTimers++; return original(fn, ms, ...rest); }; w.archiveFixture.holdRows = true; });
        await openHistory(page, 'rows');
        await page.waitForFunction(() => (window as any).archiveFixture.calls.some((c: any) => c.op === 'session_events' && c.args.id === 'rows' && c.args.after > 0));
        // The first page is painted: progress over this session's own bytes, not over every session's rows.
        const expected = await page.evaluate(() => { const own = (window as any).archiveFixture.events.filter((e: any) => e.sessionId === 'rows' && e.kind !== 'state'); const size = (list: any[]) => list.reduce((n: number, e: any) => n + e.data.length, 0); return Math.floor(size(own.slice(0, 256)) / size(own) * 100); });
        await page.waitForFunction(value => document.querySelector('#history-terminal .history-cover')?.textContent?.includes(`Cargando historial… ${value} %`), expected, { timeout: 10000 });
        await page.evaluate(() => { const h = (window as any).archiveFixture; h.zeroTimers = 0; (window as any).zeroTimers = 0; h.holdRows = false; h.release(); });
        await page.waitForFunction(() => !document.querySelector('#history-terminal .history-cover'), undefined, { timeout: 60000 });
        const turns = await page.evaluate(() => (window as any).zeroTimers);
        assert.ok(turns < rows / 5, `timer turns for ${rows} stored rows: ${turns}`);
        assert.match(await historyText(page), /ROW-1999-5/);
        const search = async (needle: string) => { await page.locator('#history-search').fill(needle); await page.keyboard.press('Enter'); return page.locator('#history-search-count').textContent(); };
        assert.match(await search('ROW-1990-3 ') ?? '', /^1 de 1/, 'painted once, in order');
        assert.doesNotMatch(await historyText(page), /Falta aquí un tramo/);
        const notice = await page.locator('#notice').isVisible() ? await page.locator('#notice-text').textContent() : '';
        assert.doesNotMatch(notice ?? '', /desincronizada|historial/i, notice ?? '');
        assert.deepEqual(await page.evaluate(() => (window as any).archiveFixture.inputs), [], 'the saved terminal query is not answered');
        t.diagnostic(`timer turns for ${rows} stored rows: ${turns}`);
      });

      await t.test('1.4.4 (B3a): an empty page that says there is more is an error at once, not a loop', async () => {
        const page = await open({ lazy: true, bulk: 30 });
        await page.evaluate(() => { (window as any).archiveFixture.emptyMore = 'old-output'; });
        await openHistory(page, 'old-output');
        await page.waitForFunction(() => document.querySelector('#notice-text')?.textContent?.startsWith('No se pudo recuperar el historial de «Formato antiguo»: Respuesta de historial inválida.'));
        await page.waitForTimeout(500);
        assert.equal((await calls(page)).filter(c => c.op === 'session_events' && c.args.id === 'old-output').length, 1);
        assert.equal(await cover(page), null, 'the cover leaves with the error');
        assert.equal(await page.locator('#connection-state').textContent(), 'Conectado');
      });

      await t.test('1.4.4 (B3b): an answer of the runner such as Unknown session is not retried', async () => {
        const page = await open({ lazy: true, bulk: 30 });
        await page.evaluate(() => { (window as any).archiveFixture.unknown = 'old-output'; });
        await openHistory(page, 'old-output');
        await page.waitForFunction(() => document.querySelector('#notice-text')?.textContent?.startsWith('No se pudo recuperar el historial de «Formato antiguo»: Unknown session'), undefined, { timeout: 2000 });
        await page.waitForTimeout(800);
        assert.equal((await calls(page)).filter(c => c.op === 'session_events' && c.args.id === 'old-output').length, 1);
      });

      await t.test('a live session shows its archived beginning and then its live output, once each; a live session without a ring reads its history at connect', async () => {
        const page = await open({ lazy: true, bulk: 3000 });
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent?.includes('NOW-3'));
        const text = await paneText(page);
        for (const marker of ['PREV-1', 'PREV-8', 'NOW-1', 'NOW-3']) assert.equal(count(text, marker), 1, text);
        assert.ok(text.indexOf('PREV-8') < text.indexOf('NOW-1'), text);
        await page.locator('button[data-filter="open"]').click();
        await page.locator('#session-list .session-item[data-session-id="legacy-live"]').click();
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent?.includes('LEG-5'));
        await page.evaluate(() => (window as any).archiveFixture.out('legacy-live', 'LEG-NEW\r\n'));
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent?.includes('LEG-NEW'));
        const legacy = await paneText(page);
        for (const marker of ['LEG-1', 'LEG-5', 'LEG-NEW']) assert.equal(count(legacy, marker), 1, legacy);
        assert.deepEqual(await page.evaluate(() => (window as any).archiveFixture.inputs), []);
      });

      await t.test('review: one session waiting for its history, or failing to read it, does not take the keyboard or the connection from the others', async () => {
        const page = await open({ lazy: true, bulk: 30, holdLegacy: true });
        await page.waitForFunction(() => (window as any).archiveFixture.legacyWaiting);
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent?.includes('NOW-3'));
        const typed = () => page.evaluate(() => ((window as any).archiveFixture.inputs as any[]).filter(i => i.id === 'prior').length);
        await page.locator('.pane:nth-child(1) .xterm-helper-textarea').focus();
        await page.keyboard.type('a');
        await page.waitForFunction(() => ((window as any).archiveFixture.inputs as any[]).some(i => i.id === 'prior'));
        assert.equal(await typed(), 1, 'the other live terminal takes input while «Antigua viva» is still reading');
        await page.evaluate(() => (window as any).archiveFixture.failLegacy());
        await page.waitForFunction(() => document.querySelector('#notice-text')?.textContent?.startsWith('No se pudo recuperar el historial de «Antigua viva»'));
        assert.equal(await page.locator('#connection-state').textContent(), 'Conectado', 'a failed read stays with its session');
        await page.keyboard.type('b');
        await page.waitForFunction(() => ((window as any).archiveFixture.inputs as any[]).filter(i => i.id === 'prior').length === 2);
        assert.deepEqual(await page.evaluate(() => ((window as any).archiveFixture.inputs as any[]).filter(i => i.id !== 'prior')), [], 'nothing reaches the session without its history');
      });

      const note = (page: Page) => page.evaluate(() => { const n = document.querySelector('#history-empty') as HTMLElement; return n.hidden ? null : n.textContent; });

      await t.test('Historial without saved output says so once the read ends; never while it reads, after a failed read or with output (1.4.1)', async () => {
        const page = await open({ lazy: true, bulk: 30, extra: true });
        await page.evaluate(() => { (window as any).archiveFixture.holdEmpty = true; });
        await openHistory(page, 'empty');
        await page.waitForFunction(() => (window as any).archiveFixture.calls.some((c: any) => c.op === 'session_events' && c.args.id === 'empty'));
        await page.waitForTimeout(300);
        assert.equal(await note(page), null, 'no note while the read is in flight');
        await page.evaluate(() => (window as any).archiveFixture.release());
        await page.waitForFunction(() => !(document.querySelector('#history-empty') as HTMLElement).hidden);
        assert.equal(await note(page), 'Esta sesión no tiene salida guardada.');
        assert.equal(await page.locator('#history-empty').evaluate(n => !!n.closest('#history-view') && !n.closest('.xterm')), true, 'outside xterm, inside the Historial view');
        await page.locator('#history-back').click();
        await openHistory(page, 'old-output');
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('OLD-9'));
        assert.equal(await note(page), null, 'a session with output has no note');
      });

      await t.test('Historial without saved output over the local limit says why (session_quota)', async () => {
        const page = await open({ lazy: true, bulk: 30, extra: true });
        await openHistory(page, 'full');
        await page.waitForFunction(() => !(document.querySelector('#history-empty') as HTMLElement).hidden);
        assert.equal(await note(page), 'No se guardó salida de esta sesión porque el historial local estaba lleno. La sesión siguió funcionando; esa salida no se puede recuperar aquí.');
      });

      await t.test('a failed history read shows its error, not the empty note', async () => {
        const page = await open({ lazy: true, bulk: 30, extra: true });
        await page.evaluate(() => { (window as any).archiveFixture.failEmpty = true; });
        await openHistory(page, 'empty');
        await page.waitForFunction(() => document.querySelector('#notice-text')?.textContent?.startsWith('No se pudo recuperar el historial de «Sin salida»'));
        await page.waitForTimeout(300);
        assert.equal(await note(page), null);
        assert.equal(await page.locator('#history-terminal .history-cover').count(), 0, 'no cover left after a failed read');
      });

      await t.test('a history read that times out is retried from its cursor: painted once, no lasting error (1.4.1)', async () => {
        const page = await open({ lazy: true, bulk: 30, fails: { 'old-output': 1 } });
        await openHistory(page, 'old-output');
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('OLD-9'), undefined, { timeout: 10000 });
        const text = await historyText(page);
        for (let i = 1; i <= 9; i++) assert.equal(count(text, `OLD-${i}`), 1, text);
        const reads = (await calls(page)).filter(c => c.op === 'session_events' && c.args.id === 'old-output');
        assert.deepEqual(reads.map(c => c.args.after), [0, 0], 'one failure, one retry from the same cursor');
        assert.doesNotMatch(await page.locator('#notice-text').textContent() ?? '', /No se pudo recuperar el historial/);
      });

      await t.test('a Codex conversation whose first history read times out takes messages once the retry succeeds (1.4.1)', async () => {
        const page = await open({ lazy: true, bulk: 30, codex: true, fails: { chat: 1 } });
        await page.waitForFunction(() => (window as any).archiveFixture.calls.filter((c: any) => c.op === 'session_events' && c.args.id === 'chat').length >= 2, undefined, { timeout: 10000 });
        await page.locator('button[data-filter="open"]').click();
        await page.locator('#session-list .session-item[data-session-id="chat"]').click();
        const field = page.locator('.pane:nth-child(1) .codex-host textarea');
        await field.waitFor(); await field.fill('Hola');
        await page.locator('.pane:nth-child(1) .codex-host button', { hasText: 'Enviar' }).click();
        await page.waitForFunction(() => ((window as any).archiveFixture.inputs as any[]).some(i => i.id === 'chat' && i.turn === 'Hola'), undefined, { timeout: 10000 });
        assert.doesNotMatch(await page.locator('#notice-text').textContent() ?? '', /No se pudo recuperar el historial|recuperando historial/);
      });

      await t.test('a read that keeps failing gives up after its retries with one error, and no loop (1.4.1)', async () => {
        const page = await open({ lazy: true, bulk: 30, codex: true, fails: { chat: 1e9 } });
        await page.waitForFunction(() => document.querySelector('#notice-text')?.textContent?.startsWith('No se pudo recuperar el historial de «Conversación»'), undefined, { timeout: 15000 });
        const reads = () => page.evaluate(() => (window as any).archiveFixture.calls.filter((c: any) => c.op === 'session_events' && c.args.id === 'chat').length);
        assert.equal(await reads(), 4, 'one read and three retries');
        await page.waitForTimeout(4000);
        assert.equal(await reads(), 4, 'nothing more on its own');
        assert.equal(await page.locator('#connection-state').textContent(), 'Conectado');
      });

      await t.test('consecutive purge markers of one reason print once; output between them, or another reason, prints the next (1.4.1)', async () => {
        const page = await open({ lazy: true, bulk: 30, purgeRuns: true });
        await openHistory(page, 'runs');
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('eliminada automáticamente'), undefined, { timeout: 10000 });
        const text = await historyText(page);
        assert.equal(count(text, 'eliminado explícitamente'), 2, text);
        assert.equal(count(text, 'eliminada automáticamente'), 1, text);
        assert.ok(text.indexOf('eliminado explícitamente') < text.indexOf('RUNS-MID') && text.indexOf('RUNS-MID') < text.lastIndexOf('eliminado explícitamente'), text);
        assert.equal(await note(page), null, 'a purge keeps its own line; no empty note');
      });

      await t.test('a session the runner trimmed reads as one line and then its retained output, with no hole or warning (1.4.1)', async () => {
        const page = await open({ lazy: true, bulk: 30, rolled: true });
        await openHistory(page, 'rolled');
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('ROLLED-3'), undefined, { timeout: 10000 });
        const text = await historyText(page);
        const line = '[Se descartó la salida más antigua de esta sesión para seguir guardando la nueva.]';
        assert.equal(count(text, line), 1, text);
        assert.ok(text.indexOf(line) < text.indexOf('ROLLED-1'), text);
        for (let i = 1; i <= 3; i++) assert.equal(count(text, `ROLLED-${i}`), 1, text);
        assert.doesNotMatch(text, /Falta aquí un tramo|Historial eliminado|BETWEEN/, text);
        assert.equal(await note(page), null, 'output was kept: no empty note');
        const notice = await page.locator('#notice').isVisible() ? await page.locator('#notice-text').textContent() : '';
        assert.doesNotMatch(notice ?? '', /desincronizada|Historial incompleto|parcial/, notice ?? '');
      });

      await t.test('a session that ended in this runner and whose ring was dropped reads its output from the archive (archivedOnly)', async () => {
        const page = await open({ lazy: true, bulk: 30, extra: true });
        await openHistory(page, 'evicted');
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('EVICTED-3'), undefined, { timeout: 10000 });
        const text = await historyText(page);
        for (let i = 1; i <= 3; i++) assert.equal(count(text, `EVICTED-${i}`), 1, text);
        assert.equal(await note(page), null);
        assert.ok((await calls(page)).some(c => c.op === 'session_events' && c.args.id === 'evicted'));
      });

      await t.test('after a purge the window reconnects, still follows live output first and reads the purged session again', async () => {
        const page = await open({ lazy: true, bulk: 3000 });
        await openHistory(page, 'bulk');
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('BULK-2999'), undefined, { timeout: 20000 });
        const before = (await calls(page)).length;
        await page.locator('#history-menu summary').click();
        // The menu shows both actions whole: it once collapsed to a sliver under the button.
        const menu = await page.locator('#history-menu .pane-menu-content').evaluate(node => {
          const box = node.getBoundingClientRect();
          return { scrolls: node.scrollHeight > node.clientHeight, inside: Array.from(node.querySelectorAll('button')).map(b => { const r = b.getBoundingClientRect(); return r.height > 0 && r.top >= box.top && r.bottom <= box.bottom && r.bottom <= innerHeight; }) };
        });
        assert.deepEqual(menu, { scrolls: false, inside: [true, true] });
        await page.locator('#history-purge').click();
        await page.waitForFunction(() => document.querySelector('#history-terminal .xterm-rows')?.textContent?.includes('Historial eliminado'), undefined, { timeout: 20000 });
        assert.doesNotMatch(await historyText(page), /BULK-2999/);
        assert.equal(await page.locator('#history-empty').isHidden(), true, 'a purge keeps its own line; no second note');
        const after = (await calls(page)).slice(before);
        assert.ok(after.some(c => c.op === 'purge_history'));
        const live = after.findIndex(c => c.op === 'terminal_live');
        assert.ok(live >= 0 && after.slice(0, live).every(c => c.op !== 'events' || c.args.after > 0), 'no global replay before live output after reconnecting');
        assert.equal(await page.locator('#connection-state').textContent(), 'Conectado');
      });
    });
  }
} finally {
  await server.close();
}
