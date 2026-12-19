/** Session lifecycle (1.4.0). A pane is for working: its picker offers Abiertas
 * (with Sin confirmar), Interrumpidas that can be continued and «Nueva
 * sesión…», never a Terminada; Dividir only brings an Abierta. Every list is
 * most recent first. An Interrumpida shows a floating recovery (Continuar
 * conversación or Empezar de nuevo aquí, Ver salida, Descartar) that never
 * resizes the terminal; continuing puts the new session in the same pane,
 * inherits the Pulso links and writes nothing to the PTY. A Terminada is read
 * in the Historial view, entering and leaving it sends no `resize`.
 * Synthetic Tauri boundary; real shell and xterm. From desktop:
 * node --test tests/browser/session-lifecycle.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, webkit, type Page } from 'playwright';
import { createServer } from 'vite';
import { installWorkbench, useDomRenderer, rect, resizeCount, workbenchReady, type WorkbenchOptions } from './workbench-fixture.ts';

const server = await createServer({ configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
await server.listen();
const url = server.resolvedUrls!.local[0];

// Runner order is creation order: the most recent session is the last one.
const lifecycle: WorkbenchOptions = {
  open: 2, closed: 1, projects: 2, nativeResume: true, bindings: ['crash-claude'],
  sessions: [
    { id: 'crash-claude', title: 'Claude caída', kind: 'claude', cwd: '/synthetic/crash', status: 'interrupted', pid: 41 },
    { id: 'crash-codex', title: 'Codex caída', kind: 'codex', cwd: '/synthetic/codex', status: 'interrupted', pid: 42 },
    { id: 'custody', title: 'Custodia', kind: 'claude', cwd: '/synthetic/custody', status: 'needs_attention', pid: 43 },
    { id: 'old-stop', title: 'Detenida vieja', kind: 'terminal', cwd: '/synthetic/old', status: 'stopped' },
  ],
};
const paneSession = (page: Page, pane = 1) => page.evaluate(pane => (document.querySelector(`#session-${pane - 1}`) as HTMLElement).dataset.sessionId ?? '', pane);
const listIds = (page: Page, selector: string) => page.locator(selector).evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.sessionId));
const stored = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('jauria:session-dismissed:/synthetic-profile') ?? 'null'));
/** Rule (1.4.0): a continuation counts once consecutive status reads see it running for about a second. */
async function confirmRunning(page: Page, id: string) {
  await page.evaluate(id => (window as any).workbench.setStatus(id, 'running'), id);
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('jauria:session-dismissed:/synthetic-profile') ?? 'null') !== null, undefined, { timeout: 6000 });
}
const focusIn = (page: Page) => page.evaluate(() => {
  const a = document.activeElement; if (!a || a === document.body) return 'body';
  return a.id || (a as HTMLElement).dataset.recovery || a.className;
});

try {
  for (const engine of [chromium, webkit]) {
    await test(`${engine.name()}: session lifecycle`, async t => {
      const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {});
      t.after(() => browser.close());
      async function open(options: WorkbenchOptions = lifecycle, width = 1220) {
        const page = await browser.newPage({ viewport: { width, height: 800 } }); t.after(() => page.close());
        await installWorkbench(page, options); await workbenchReady(page, url); return page;
      }

      await t.test('reopening restores live output and reads the interrupted archive only on demand', async () => {
        const context = await browser.newContext({ viewport: { width: 1220, height: 800 } });
        try {
          const options: WorkbenchOptions = { ...lifecycle, archive: 'tail', history: [
            { sessionId: 'open-0', kind: 'output', data: btoa('live restored\r\n\x1b[6n') },
            { sessionId: 'crash-claude', kind: 'output', data: btoa('private local tail\r\n') },
          ] };
          for (let visit = 0; visit < 2; visit++) {
            const page = await context.newPage();
            await useDomRenderer(page);
            await installWorkbench(page, options);
            await workbenchReady(page, url);
            await page.locator('.pane .xterm-rows').filter({ hasText: 'live restored' }).waitFor();
            assert.equal(await paneSession(page), 'open-0');
            assert.deepEqual(await page.evaluate(() => (window as any).workbench.inputs), []);
            if (!visit) { await page.close(); continue; }
            await page.locator('#session-list .session-item[data-session-id="crash-claude"]').click();
            const card = page.locator('.pane-recovery:visible');
            await card.getByRole('button', { name: 'Continuar conversación' }).waitFor();
            assert.match(await card.innerText(), /Claude Code · \/synthetic\/crash/);
            assert.equal(await card.locator('pre').textContent(), '');
            const reads = () => page.evaluate(() => (window as any).workbench.reads.filter(([, id]: string[]) => id === 'crash-claude'));
            assert.deepEqual(await reads(), []);
            await card.locator('summary').click();
            await card.locator('pre').filter({ hasText: 'private local tail' }).waitFor();
            assert.deepEqual(await reads(), [['session_tail_start', 'crash-claude'], ['session_events', 'crash-claude']]);
            await card.locator('summary').click();
            await page.waitForFunction(() => document.querySelector('.pane-recovery:not([hidden]) pre')?.textContent === '');
            const { inputs, calls, unexpected } = await page.evaluate(() => {
              const { inputs, calls, unexpected } = (window as any).workbench; return { inputs, calls, unexpected };
            });
            assert.ok(calls.includes('native_binding'));
            assert.deepEqual(calls.filter((op: string) => ['input', 'mark_seen', 'codex_permission', 'codex_turn', 'resume_native', 'codex_resume', 'start'].includes(op)), []);
            assert.deepEqual(inputs, []);
            assert.deepEqual(unexpected, []);
          }
        } finally { await context.close(); }
      });

      await t.test('older runner: pages without tail or native resume, including purged Historial', async () => {
        const page = await open({ ...lifecycle, archive: 'pages', nativeResume: false, history: [
          { sessionId: 'crash-claude', kind: 'output', data: btoa('legacy tail') },
          { sessionId: 'old-stop', kind: 'purged', data: JSON.stringify({ reason: 'explicit_history_purge', firstSeq: 2, lastSeq: 2 }) },
        ] });
        await page.locator('#session-list .session-item[data-session-id="crash-claude"]').click();
        const card = page.locator('.pane-recovery:visible');
        await card.getByRole('button', { name: 'Empezar de nuevo aquí' }).waitFor();
        assert.match(await card.innerText(), /Identidad sin confirmar/);
        await card.locator('summary').click();
        await card.locator('pre').filter({ hasText: 'legacy tail' }).waitFor();
        await page.locator('button[data-filter="closed"]').click();
        await page.locator('#session-list .session-item[data-session-id="old-stop"]').click();
        await page.locator('#history-context summary').click();
        await page.locator('#history-context pre').filter({ hasText: 'Salida guardada eliminada' }).waitFor();
        assert.match(await page.locator('#history-context').innerText(), /Terminal · \/synthetic\/old/);
        assert.match(await page.locator('#history-note').innerText(), /Proceso cerrado/);
        assert.equal(await page.locator('#history-continue').isHidden(), true);
        assert.equal(await page.locator('.pane-recovery pre').count(), 0);
        const calls = await page.evaluate(() => (window as any).workbench.calls as string[]);
        assert.ok(calls.includes('session_events'));
        assert.deepEqual(calls.filter(op => ['native_binding', 'session_tail_start', 'mark_seen', 'resume_native', 'input'].includes(op)), []);
        assert.deepEqual(await page.evaluate(() => (window as any).workbench.unexpected), []);
      });

      await t.test('automatic recovery without Claude identity shows only retained text and a fresh start', async () => {
        const page = await open({ open: 0, closed: 0, nativeResume: true, archive: 'tail', sessions: [
          { id: 'partial', title: 'Incompleta', kind: 'claude', cwd: '/synthetic/partial', status: 'failed', pid: 93,
            detail: { exitCode: 9, outputNotRetained: true } },
        ], history: [{ sessionId: 'partial', kind: 'output', data: btoa('retained only') }] });
        const card = page.locator('.pane-recovery:visible');
        await card.getByRole('button', { name: 'Empezar de nuevo aquí' }).waitFor();
        assert.equal(await paneSession(page), 'partial');
        assert.match(await card.innerText(), /No se registró la identidad/);
        assert.match(await card.innerText(), /Historial parcial/);
        assert.match(await card.innerText(), /código 9/);
        await card.locator('summary').click();
        await card.locator('pre').filter({ hasText: 'retained only' }).waitFor();
        assert.deepEqual(await page.evaluate(() => {
          const w = (window as any).workbench;
          return [w.calls.filter((op: string) => ['native_binding', 'mark_seen', 'input', 'start', 'resume_native'].includes(op)), w.unexpected];
        }), [['native_binding'], []]);
      });

      await t.test('response lost after Claude started: retry uses the same id and creates a single successor', async () => {
        const page = await open();
        await page.evaluate(() => (window as any).workbench.resumeMode('lost'));
        await page.locator('#session-list .session-item[data-session-id="crash-claude"]').click();
        const button = page.locator('.pane-recovery:visible').getByRole('button', { name: 'Continuar conversación' });
        await button.click();
        await page.locator('#notice-text').filter({ hasText: 'Respuesta perdida' }).waitFor();
        assert.equal(await paneSession(page), 'crash-claude');
        await button.click();
        await page.waitForFunction(() => document.querySelector<HTMLElement>('#session-0')?.dataset.sessionId?.startsWith('claude-'));
        const id = await paneSession(page);
        const result = await page.evaluate(() => {
          const w = (window as any).workbench;
          return [w.native.filter(([op]: string[]) => op === 'resume_native').map((c: string[]) => c[2]),
            w.sessions.filter((s: any) => s.id.startsWith('claude-')).length, w.inputs, w.unexpected];
        });
        assert.deepEqual(result, [[id, id], 1, [], []]);
      });

      await t.test('a rejected Claude binding is retried once on the next selection', async () => {
        const page = await open({ ...lifecycle, failFirstBinding: 'crash-claude' });
        const row = page.locator('#session-list .session-item[data-session-id="crash-claude"]');
        const card = page.locator('.pane-recovery:visible');
        await row.click();
        await card.getByText('Identidad o continuación sin confirmar.').waitFor();
        await page.locator('#session-list .session-item[data-session-id="open-0"]').click();
        assert.equal(await page.evaluate(() => (window as any).workbench.calls.filter((op: string) => op === 'native_binding').length), 1);
        await row.click();
        await card.getByRole('button', { name: 'Continuar conversación' }).waitFor();
        assert.deepEqual(await page.evaluate(() => {
          const w = (window as any).workbench;
          return [w.calls.filter((op: string) => ['native_binding', 'resume_native', 'input', 'start'].includes(op)), w.unexpected];
        }), [['native_binding', 'native_binding'], []]);
      });

      await t.test('internal Codex resume rejects native turns without a thread', async () => {
        const page = await open({ open: 1, closed: 0, nativeTurns: ['missing'], sessions: [{
          id: 'missing', title: 'Sin hilo', cwd: '/synthetic/app', kind: 'codex', transport: 'app-server', status: 'running',
          codex: { generation: 4, nativeThreadId: null, status: 'interrupted' },
        }] });
        await page.locator('#session-list .session-item[data-session-id="missing"]').click();
        const chat = page.locator('.codex-conversation:visible');
        await chat.getByText('Runner conectado · Interrumpido').waitFor();
        const button = chat.getByRole('button', { name: 'Continuar conversación' });
        await button.waitFor();
        assert.equal(await button.isDisabled(), true);
        await button.dispatchEvent('click');
        assert.deepEqual(await page.evaluate(() => {
          const w = (window as any).workbench;
          return [w.calls.includes('codex_resume'), w.unexpected];
        }), [false, []]);
      });

      await t.test('a rejected local excerpt preserves the verified Codex continuation', async () => {
        const page = await open({ open: 1, closed: 0, nativeTurns: ['excerpt'], archive: 'pages', failHistory: 'excerpt', sessions: [{
          id: 'excerpt', title: 'Extracto', cwd: '/synthetic/app', kind: 'codex', transport: 'app-server', status: 'interrupted',
          codex: { generation: 4, nativeThreadId: 'thread', status: 'interrupted' },
        }] });
        await page.locator('#session-list .session-item[data-session-id="excerpt"]').click();
        const card = page.locator('.pane-recovery:visible');
        const resume = card.getByRole('button', { name: 'Continuar conversación' });
        await resume.waitFor();
        await card.locator('summary').click();
        await page.locator('#notice-text').filter({ hasText: 'Lectura rechazada' }).waitFor();
        assert.ok(await resume.isVisible());
        assert.ok(await resume.isEnabled());
      });

      await t.test('Codex resumes while the interrupted generation still has a pending history read', async () => {
        const page = await open({ open: 1, closed: 0, nativeTurns: ['pending'], archive: 'pages', holdFirstHistory: 'pending',
          sessions: [{ id: 'pending', title: 'Pendiente', cwd: '/synthetic/app', kind: 'codex', transport: 'app-server',
            status: 'interrupted', codex: { generation: 4, nativeThreadId: 'thread', status: 'interrupted' } }],
          history: [{ sessionId: 'pending', kind: 'provider', data: JSON.stringify({ method: 'notice', params: { text: 'historial recuperado' } }) }] });
        await page.locator('#session-list .session-item[data-session-id="pending"]').click();
        const card = page.locator('.pane-recovery:visible');
        await card.getByRole('button', { name: 'Continuar conversación' }).click();
        await card.waitFor({ state: 'hidden' });
        await page.evaluate(() => {
          const w = (window as any).workbench;
          if (w.sessions.find((s: any) => s.id === 'pending').codex.generation !== 5 ||
              w.calls.lastIndexOf('status') < w.calls.indexOf('codex_resume')) throw Error('Resume still pending');
          w.releaseHistory();
        });
        await page.locator('.codex-conversation:visible .codex-conversation-entry pre').filter({ hasText: 'historial recuperado' }).waitFor();
        await page.locator('.codex-conversation:visible textarea:enabled').waitFor();
        assert.deepEqual(await page.evaluate(() => {
          const w = (window as any).workbench;
          return [w.reads.filter(([, id]: string[]) => id === 'pending').length,
            w.calls.filter((op: string) => ['codex_resume', 'codex_turn', 'codex_permission', 'input', 'mark_seen'].includes(op)), w.unexpected];
        }), [2, ['codex_resume'], []]);
      });

      for (const mode of ['manual', 'automatic']) await t.test(`Codex blocks input and restores missed output once on ${mode} retry`, async () => {
        const page = await open({ open: 1, closed: 0, nativeTurns: ['retry'], archive: 'pages', failHistory: 'retry', persistentAttention: 'retry', sessions: [{
          id: 'retry', title: 'Reintento', cwd: '/synthetic/app', kind: 'codex', transport: 'app-server', status: 'interrupted',
          codex: { generation: 4, nativeThreadId: 'thread', status: 'interrupted' },
        }], history: [{ sessionId: 'retry', kind: 'provider', data: JSON.stringify({ method: 'notice', params: { text: 'texto recuperado' } }) }] });
        const row = page.locator('#session-list .session-item[data-session-id="retry"]');
        const reads = () => page.evaluate(() => (window as any).workbench.reads.filter(([, id]: string[]) => id === 'retry').length);
        await row.click();
        const resume = page.locator('.pane-recovery:visible').getByRole('button', { name: 'Continuar conversación' });
        await resume.waitFor();
        assert.equal(await reads(), 0);
        await resume.click();
        await page.locator('#notice-text').filter({ hasText: 'Lectura rechazada' }).waitFor();
        await page.locator('.pane-recovery:visible').waitFor({ state: 'hidden' });
        const composer = page.locator('.codex-conversation:visible textarea');
        const retry = page.getByRole('button', { name: 'Reintentar', exact: true });
        await retry.waitFor();
        assert.ok(await page.getByText('No se pudo cargar el historial', { exact: true }).isVisible());
        assert.ok(await composer.isVisible());
        assert.ok(await composer.isDisabled());
        assert.ok(await page.locator('.codex-conversation:visible button[type=submit]').isDisabled());
        const assertUnseen = async () => {
          assert.equal(await row.getAttribute('data-unseen'), 'true');
          assert.equal(await page.locator('#session-alerts').getAttribute('data-unread'), '1');
          assert.equal(await page.evaluate(() => (window as any).workbench.calls.includes('mark_seen')), false);
        };
        await page.locator('#session-list [data-session-id="retry"][data-unseen="true"]').waitFor();
        await assertUnseen();
        // Explicit reselection would queue mark_seen for delivery when history becomes ready.
        await row.click();
        await assertUnseen();
        const seq = await page.evaluate(() => {
          const w = (window as any).workbench;
          w.provider('retry', 'userPrompt', { text: 'pregunta previa' });
          return w.provider('retry', 'item/agentMessage/delta', { itemId: 'm', delta: 'respuesta durante el fallo' });
        });
        // Wait for the global cursor to pass both rows while session_events still fails.
        await page.waitForFunction(seq => Number(document.querySelector<HTMLElement>('#workbench')?.dataset.renderedSeq) >= seq, seq);
        const entries = page.locator('.codex-conversation:visible .codex-conversation-entry pre');
        assert.equal(await entries.count(), 0);
        assert.ok(await composer.isDisabled());
        const before = await reads();
        if (mode === 'manual') {
          // Only the click restores the fixture, so a timer cannot win the race.
          await retry.evaluate(button => button.addEventListener('click', () => (window as any).workbench.restoreHistory(), { capture: true, once: true }));
          await retry.click();
        } else await page.evaluate(() => (window as any).workbench.restoreHistory());
        await retry.waitFor({ state: 'hidden' });
        assert.ok(await composer.isEnabled());
        assert.ok(await reads() > before);
        await assertUnseen();
        // A new frameless finish on a focused, recovered pane would be marked automatically
        // without the read-only visit. Wait for two status reads to cover a poll already in flight.
        const polls = await page.evaluate(() => {
          const w = (window as any).workbench;
          w.finishTurn();
          return w.calls.filter((op: string) => op === 'status').length;
        });
        await page.waitForFunction(n => (window as any).workbench.calls.filter((op: string) => op === 'status').length >= n + 2, polls);
        await assertUnseen();
        assert.deepEqual(await entries.allTextContents(), ['texto recuperado', 'pregunta previa', 'respuesta durante el fallo']);
        assert.deepEqual(await page.evaluate(() => {
          const w = (window as any).workbench;
          return [w.calls.filter((op: string) => ['codex_resume', 'codex_turn', 'codex_permission', 'input', 'mark_seen'].includes(op)), w.unexpected];
        }), [['codex_resume'], []]);
      });

      await t.test('Codex requires a native turn and continues only the verified generation', async () => {
        const page = await open({ open: 1, closed: 0, nativeTurns: ['yes'],
          history: [{ sessionId: 'no', kind: 'provider', data: JSON.stringify({ method: 'notice', params: { text: 'fila\u2028'.repeat(20) } }) }],
          sessions: ['yes', 'no'].map(id => ({
          id, title: id, cwd: '/synthetic/app', kind: 'codex', transport: 'app-server', status: 'interrupted',
          codex: { generation: 4, nativeThreadId: 'thread-' + id, status: 'interrupted' },
        })) });
        const card = page.locator('.pane-recovery:visible');
        await page.locator('#session-list .session-item[data-session-id="no"]').click();
        await card.getByRole('button', { name: 'Empezar de nuevo aquí' }).waitFor();
        assert.match(await card.innerText(), /turnos nativos/);
        await card.locator('summary').click();
        await card.locator('pre').filter({ hasText: 'fila' }).waitFor();
        assert.equal(await card.locator('pre').textContent(), Array(12).fill('fila').join('\n'));
        await page.locator('#session-list .session-item[data-session-id="yes"]').click();
        const resume = card.getByRole('button', { name: 'Continuar conversación' });
        await resume.waitFor();
        assert.equal(await page.evaluate(() => (window as any).workbench.calls.includes('codex_resume')), false);
        await resume.click();
        await page.waitForFunction(() => (window as any).workbench.sessions.find((s: any) => s.id === 'yes').status === 'running' && !document.querySelector('.pane-recovery:not([hidden])'));
        assert.equal(await paneSession(page), 'yes');
        assert.deepEqual(await page.evaluate(() => {
          const w = (window as any).workbench;
          return [w.native.filter(([op]: string[]) => op === 'codex_resume'), w.calls.filter((op: string) => ['input', 'codex_turn', 'codex_permission'].includes(op)), w.unexpected];
        }), [[['codex_resume', { id: 'yes', generation: 4 }]], [], []]);
      });

      await t.test('the picker offers Abiertas (Sin confirmar marked), continuable Interrumpidas and «Nueva sesión…», most recent first; never a Terminada', async () => {
        const page = await open();
        assert.equal(await paneSession(page), 'open-0', 'the first Abierta opens first, as before 1.4.0');
        await page.locator('#session-0').click(); await page.locator('.pane:nth-child(1) .session-picker-search').waitFor();
        const rows = await page.locator('.pane:nth-child(1) .session-picker-option').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.sessionId));
        assert.deepEqual(rows, ['', 'custody', 'open-1', 'open-0', 'crash-claude', ':new']);
        const groups = await page.locator('.pane:nth-child(1) .session-picker-group').allTextContents();
        assert.deepEqual(groups, ['Abiertas', 'Interrumpidas · revisar continuación']);
        assert.match(await page.locator('.pane:nth-child(1) [data-session-id="custody"] .session-picker-detail').textContent() ?? '', /Sin confirmar — ocupa plaza/);
        // Search keeps «Nueva sesión…» as the way out.
        await page.keyboard.type('nada coincide');
        assert.deepEqual(await page.locator('.pane:nth-child(1) .session-picker-option').evaluateAll(n => n.map(x => (x as HTMLElement).dataset.sessionId)), [':new']);
        await page.locator('.pane:nth-child(1) [data-session-id=":new"]').click();
        await page.locator('#new-session-dialog[open]').waitFor();
        await page.keyboard.press('Escape');
        assert.equal(await focusIn(page), 'session-0', 'cancelling returns to the pane trigger, never body');
        assert.deepEqual(await page.evaluate(() => (window as any).workbench.inputs), [], 'no key reached the PTY');
      });

      await t.test('Dividir brings the most recent other Abierta; with none the second pane stays empty', async () => {
        const page = await open({ ...lifecycle, open: 3 });
        assert.equal(await paneSession(page), 'open-0');
        await page.locator('#toggle-split').click(); await page.waitForTimeout(300);
        assert.equal(await paneSession(page, 2), 'open-2', 'the most recent Abierta not in the other pane');
        const lone = await open({ ...lifecycle, open: 1 });
        await lone.locator('#toggle-split').click(); await lone.waitForTimeout(300);
        assert.equal(await paneSession(lone, 2), '', 'never an Interrumpida, Sin confirmar or Terminada');
        assert.equal(await lone.locator('.pane:nth-child(2) .empty').isVisible(), true);
      });

      await t.test('sidebar: Interrumpidas on top of Abiertas, Historial only Terminadas, both most recent first; Descartar is remembered', async () => {
        const page = await open();
        assert.equal(await page.locator('#session-list > section').first().getAttribute('data-lifecycle'), 'interrupted');
        assert.deepEqual(await listIds(page, '.session-group-interrupted .session-item'), ['crash-codex', 'crash-claude']);
        assert.equal(await page.locator('#session-list .session-item[data-session-id="custody"]').count(), 1, 'Sin confirmar is an Abierta');
        await page.locator('button[data-filter="closed"]').click();
        assert.deepEqual(await listIds(page, '#session-list .session-item'), ['old-stop', 'closed-0']);
        await page.locator('button[data-filter="open"]').click();
        const dismiss = page.locator('.session-dismiss[data-session-id="crash-codex"]');
        assert.equal(await dismiss.getAttribute('title'), 'La pasa a Terminadas; no borra nada');
        await dismiss.click();
        assert.deepEqual(await listIds(page, '.session-group-interrupted .session-item'), ['crash-claude']);
        assert.equal(await focusIn(page), 'quiet session-dismiss', 'focus stays on the next Descartar');
        assert.deepEqual(await stored(page), { schemaVersion: 1, sessions: [['crash-codex', null]] });
        await page.locator('button[data-filter="closed"]').click();
        assert.deepEqual(await listIds(page, '#session-list .session-item'), ['old-stop', 'crash-codex', 'closed-0']);
        await page.reload(); await page.waitForFunction(() => document.querySelector('#connection-state')?.textContent === 'Conectado'); await page.waitForTimeout(400);
        assert.deepEqual(await listIds(page, '.session-group-interrupted .session-item'), ['crash-claude'], 'survives a reload');
      });

      await t.test('Interrumpida: the recovery floats over the pane, Ver salida folds it, Continuar conversación uses the same pane and writes nothing', async () => {
        const page = await open();
        const host = await rect(page, '.pane:nth-child(1) .terminal-host'); const resizes = await resizeCount(page);
        await page.locator('#session-list .session-item[data-session-id="crash-claude"]').click();
        assert.equal(await paneSession(page), 'crash-claude');
        const recovery = page.locator('.pane:nth-child(1) .pane-recovery');
        await recovery.getByRole('button', { name: 'Continuar conversación' }).waitFor();
        assert.equal(await recovery.locator('[data-recovery="primary"]').innerText(), 'Continuar conversación');
        assert.match(await recovery.innerText(), /causa sin confirmar/);
        assert.equal(await focusIn(page), 'primary', 'the keyboard lands on the recovery, not on a dead terminal');
        await recovery.locator('[data-recovery="output"]').click();
        assert.equal(await recovery.getAttribute('data-folded'), 'true');
        assert.equal(await recovery.locator('[data-recovery="expand"]').isVisible(), true);
        await page.waitForTimeout(300);
        assert.deepEqual(await rect(page, '.pane:nth-child(1) .terminal-host'), host, 'the overlay never changes the terminal');
        assert.equal(await resizeCount(page), resizes, 'no resize from showing or folding it');
        await recovery.locator('[data-recovery="primary"]').click();
        await page.waitForFunction(() => (document.querySelector('#session-0') as HTMLElement).dataset.sessionId?.startsWith('claude-'));
        const next = await paneSession(page);
        assert.deepEqual(await page.evaluate(() => (window as any).workbench.native.filter((c: any) => c[0] === 'resume_native').map((c: any) => c[1])), ['crash-claude']);
        assert.deepEqual(await page.evaluate(() => (window as any).workbench.inputs), [], 'nothing is pasted or sent');
        assert.equal(await stored(page), null, 'not marked while the new session is only starting');
        await confirmRunning(page, next);
        assert.deepEqual(await stored(page), { schemaVersion: 1, sessions: [['crash-claude', next]] }, 'the original is marked continued');
        assert.deepEqual(await listIds(page, '.session-group-interrupted .session-item'), ['crash-codex']);
        await page.locator('button[data-filter="closed"]').click();
        assert.equal(await page.locator('#session-list .session-item[data-session-id="crash-claude"]').count(), 1, 'continued: Terminada');
      });

      await t.test('1.4.4: cut by the runner shutdown → Interrumpidas with its cause, Continuar and no bell; a freed slot is Terminada', async () => {
        const page = await open({ open: 1, closed: 0, nativeResume: true, bindings: ['shut-claude'], sessions: [
          { id: 'shut-claude', title: 'Claude apagada', kind: 'claude', cwd: '/synthetic/shut', status: 'interrupted', pid: 51, detail: { exitCode: 1, signaled: true, wait: 'Killed: 9', cause: 'shutdown' } },
          { id: 'freed', title: 'Plaza liberada', kind: 'claude', cwd: '/synthetic/freed', status: 'released', pid: 52 },
          { id: 'never', title: 'No arrancó', kind: 'terminal', cwd: '/synthetic/never', status: 'failed', detail: { reason: 'spawn' } },
        ] });
        assert.deepEqual(await listIds(page, '.session-group-interrupted .session-item'), ['never', 'shut-claude']);
        assert.equal(await page.locator('.session-group-interrupted .session-item[data-session-id="shut-claude"]').getAttribute('data-status'), 'interrupted');
        const bell = await page.evaluate(() => (document.querySelector('#session-list .session-item[data-session-id="shut-claude"]') as HTMLElement).dataset.attention);
        assert.equal(bell, 'false', 'a shutdown is not an alert');
        assert.equal(await page.evaluate(() => (document.querySelector('#session-list .session-item[data-session-id="never"]') as HTMLElement).dataset.attention), 'true', 'a failure still is');
        await page.locator('#session-list .session-item[data-session-id="shut-claude"]').click();
        const recovery = page.locator('.pane:nth-child(1) .pane-recovery');
        await recovery.getByRole('button', { name: 'Continuar conversación' }).waitFor();
        assert.match(await recovery.innerText(), /Interrumpida por apagado del runner/);
        assert.equal(await recovery.locator('[data-recovery="primary"]').innerText(), 'Continuar conversación');
        await page.locator('#session-list .session-item[data-session-id="never"]').click();
        await page.waitForFunction(() => /No se inició/.test(document.querySelector('.pane:nth-child(1) .pane-recovery')?.textContent ?? ''));
        await page.locator('button[data-filter="closed"]').click();
        assert.deepEqual(await listIds(page, '#session-list .session-item'), ['freed']);
        assert.equal(await page.locator('#status-finished').isHidden(), true, 'a historical release is not a finished turn');
        const freedRow = page.locator('#session-list .session-item[data-session-id="freed"]');
        assert.match(await freedRow.innerText(), /Se liberó la plaza.*liberación confirmada por Jauría/s);
        assert.doesNotMatch(await freedRow.innerText(), /Proceso cerrado|estado final confirmado por el runner/);
        await page.locator('#session-list .session-item[data-session-id="freed"]').click();
        await page.locator('#history-view').waitFor();
        assert.match(await page.locator('#history-state').innerText(), /^Terminada · Se liberó la plaza · solo lectura/);
      });

      await t.test('a historical exited session stays out of the finished counter and turn group', async () => {
        const page = await open({ open: 0, closed: 1 });
        assert.equal(await page.locator('#status-finished').isHidden(), true);
        await page.locator('button[data-filter="closed"]').click();
        await page.locator('#agent-grouping').click();
        assert.equal(await page.locator('#session-list .session-group[data-activity="finished"]').count(), 0);
        assert.match(await page.locator('#session-list .session-group[data-activity="closed"]').innerText(), /closed-0|Proceso cerrado/i);
      });

      await t.test('no free slot: Continuar conversación says why and starts nothing', async () => {
        const page = await open({ ...lifecycle, limit: 2 });
        await page.locator('#session-list .session-item[data-session-id="crash-claude"]').click();
        await page.locator('.pane:nth-child(1) [data-recovery="primary"]').click();
        await page.waitForFunction(() => document.querySelector('#notice')?.classList.contains('error'));
        assert.match(await page.locator('#notice-text').innerText(), /límite de 2 sesiones/);
        assert.deepEqual(await page.evaluate(() => (window as any).workbench.native.filter((c: any) => c[0] === 'resume_native')), []);
        assert.equal(await paneSession(page), 'crash-claude');
      });

      await t.test('Codex in a terminal: Empezar de nuevo aquí opens Nueva sesión prefilled; Descartar leaves the pane', async () => {
        const page = await open();
        await page.locator('#session-list .session-item[data-session-id="crash-codex"]').click();
        const recovery = page.locator('.pane:nth-child(1) .pane-recovery');
        assert.equal(await recovery.locator('[data-recovery="primary"]').innerText(), 'Empezar de nuevo aquí');
        assert.match(await recovery.innerText(), /Codex en terminal no permite continuar la conversación/);
        await recovery.locator('[data-recovery="primary"]').click();
        await page.locator('#new-session-dialog[open]').waitFor();
        assert.equal(await page.locator('#session-title').inputValue(), 'Codex caída');
        assert.equal(await page.locator('input[name=provider][value=codex]').isChecked(), true);
        assert.equal(await page.locator('#session-folder').inputValue(), '/synthetic/codex');
        await page.locator('#cancel-session').click();
        await recovery.locator('[data-recovery="dismiss"]').click();
        await page.waitForFunction(() => (document.querySelector('#session-0') as HTMLElement).dataset.sessionId !== 'crash-codex');
        assert.match(await page.locator('#notice-text').innerText(), /pasó a Terminadas.*no se borró nada/);
        assert.notEqual(await focusIn(page), 'body');
      });

      await t.test('continuing inherits the Pulso project and phase links of the original, with a visible notice', async () => {
        const page = await open({ ...lifecycle, pulsoLinks: [{ sessionId: 'crash-claude', projectId: 'p0', via: 'project' }, { sessionId: 'crash-claude', projectId: 'p1', via: 'item' }],
          boardItems: [{ id: 'item-7', projectId: 'p1', title: 'Fase sintética', status: 'doing', session: { id: 'crash-claude', source: 'link' }, checkpointCount: 0 }] });
        await page.locator('#session-list .session-item[data-session-id="crash-claude"]').click();
        await page.locator('.pane:nth-child(1) [data-recovery="primary"]').click();
        await page.waitForFunction(() => (document.querySelector('#session-0') as HTMLElement).dataset.sessionId?.startsWith('claude-'));
        const next = await paneSession(page);
        await page.waitForTimeout(1500);
        assert.deepEqual(await page.evaluate(() => (window as any).workbench.links), [], 'no link before the new session is confirmed running');
        await confirmRunning(page, next);
        await page.waitForFunction(() => (window as any).workbench.links.length === 2);
        assert.deepEqual(await page.evaluate(() => (window as any).workbench.links), [
          { projectId: 'p0', sessionId: next, requestId: `resume-link-${next}-project-p0` },
          { itemId: 'item-7', sessionId: next, requestId: `resume-link-${next}-item-item-7` },
        ]);
        await page.waitForFunction(() => /vinculada en Pulso como la original/.test(document.querySelector('#notice-text')?.textContent ?? ''));
        assert.match(await page.locator('#notice-text').innerText(), /Proyecto sintético 1.*una fase de «Proyecto sintético 2»/);
        assert.deepEqual(await page.evaluate(() => (window as any).workbench.inputs), []);
      });

      await t.test('real-length project and phase ids still link: the request id fits Pulso and is the same one the Pulso panel uses (1.4.1)', async () => {
        // Profile shapes: projects of 33–44 characters; the new session is claude-<uuid> (43). The old composed id was > 80 and Pulso refused it.
        const p0 = 'proyecto-0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d', p1 = 'proyecto-9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e';
        const item = 'fase-1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
        const page = await open({ ...lifecycle, projectIds: [p0, p1], pulsoLinks: [{ sessionId: 'crash-claude', projectId: p0, via: 'project' }, { sessionId: 'crash-claude', projectId: p1, via: 'item' }],
          boardItems: [{ id: item, projectId: p1, title: 'Fase sintética', status: 'doing', session: { id: 'crash-claude', source: 'link' }, checkpointCount: 0 }] });
        await page.locator('#session-list .session-item[data-session-id="crash-claude"]').click();
        await page.locator('.pane:nth-child(1) [data-recovery="primary"]').click();
        await page.waitForFunction(() => (document.querySelector('#session-0') as HTMLElement).dataset.sessionId?.startsWith('claude-'));
        const next = await paneSession(page);
        await confirmRunning(page, next);
        await page.waitForFunction(() => /Conversación continuada/.test(document.querySelector('#notice-text')?.textContent ?? ''));
        const notice = await page.locator('#notice-text').innerText();
        assert.doesNotMatch(notice, /No se pudo vincular/, notice);
        const links = await page.evaluate(() => (window as any).workbench.links);
        assert.equal(links.length, 2, notice);
        const { linkRequestId } = await import('../../src/pulso-link-id.ts');
        assert.deepEqual(links, [
          { projectId: p0, sessionId: next, requestId: await linkRequestId('resume', next, 'project', p0) },
          { itemId: item, sessionId: next, requestId: await linkRequestId('resume', next, 'item', item) },
        ]);
        for (const link of links) { assert.ok(link.requestId.length <= 80); assert.match(link.requestId, /^rl1-[0-9a-f]{64}$/); }
        assert.match(notice, /vinculada en Pulso como la original/);
      });

      await t.test('continuing from the Pulso panel sends the very same link request as the common continuation: one link (1.4.1)', async () => {
        const p0 = 'proyecto-0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d';
        const page = await open({ ...lifecycle, projectIds: [p0, 'p1'], mainSessions: { [p0]: 'crash-claude' }, pulsoLinks: [{ sessionId: 'crash-claude', projectId: p0, via: 'project' }] });
        await page.locator('#open-pulso').click();
        await page.getByRole('button', { name: /^Abrir tablero Proyecto sintético 1/ }).click();
        const resume = page.locator('.pulso-board-toolbar').getByRole('button', { name: /Continuar sesión principal/ });
        await resume.click();
        await page.waitForFunction(() => (window as any).workbench.sessions.some((s: any) => s.id.startsWith('claude-')));
        const next: string = await page.evaluate(() => (window as any).workbench.sessions.find((s: any) => s.id.startsWith('claude-')).id);
        await confirmRunning(page, next);
        // Both paths link the new session to the project: the panel (its scope) and the common continuation (inherited link).
        await page.waitForFunction(() => (window as any).workbench.linkCalls.length >= 2, undefined, { timeout: 8000 });
        await page.waitForTimeout(500);
        const { linkRequestId } = await import('../../src/pulso-link-id.ts');
        const expected = { projectId: p0, sessionId: next, requestId: await linkRequestId('resume', next, 'project', p0) };
        const calls = await page.evaluate(() => (window as any).workbench.linkCalls);
        assert.equal(calls.length, 2, JSON.stringify(calls));
        for (const call of calls) assert.deepEqual(call, expected, 'same requestId and same arguments from both paths');
        assert.deepEqual(await page.evaluate(() => (window as any).workbench.links), [expected], 'one link: the second request reuses the receipt');
      });

      await t.test('a continuation that fails to start is never accepted: the original stays, a retry is a new request (Codex ronda 2, 1)', async () => {
        const page = await open();
        await page.evaluate(() => (window as any).workbench.resumeMode('failed'));
        await page.locator('#session-list .session-item[data-session-id="crash-claude"]').click();
        await page.locator('.pane:nth-child(1) [data-recovery="primary"]').click();
        await page.waitForFunction(() => document.querySelector('#notice')?.classList.contains('error'));
        assert.match(await page.locator('#notice-text').innerText(), /no llegó a arrancar.*sigue en Interrumpidas/);
        assert.equal(await paneSession(page), 'crash-claude', 'the pane keeps the original');
        assert.equal(await stored(page), null, 'the original is not marked continued');
        await page.evaluate(() => (window as any).workbench.resumeMode('ok'));
        await page.locator('.pane:nth-child(1) [data-recovery="primary"]').click();
        await page.waitForFunction(() => (window as any).workbench.native.filter((c: any) => c[0] === 'resume_native').length === 2);
        const ids = await page.evaluate(() => (window as any).workbench.native.filter((c: any) => c[0] === 'resume_native').map((c: any) => c[2]));
        assert.notEqual(ids[0], ids[1], 'the retry asks for a new session, not the failed row');
        await page.waitForFunction(() => (document.querySelector('#session-0') as HTMLElement).dataset.sessionId?.startsWith('claude-'));
      });

      await t.test('a continuation that ends right after starting is not marked nor linked; the original stays in Interrumpidas (Codex ronda 2, 3)', async () => {
        const page = await open({ ...lifecycle, pulsoLinks: [{ sessionId: 'crash-claude', projectId: 'p0', via: 'project' }] });
        await page.locator('#session-list .session-item[data-session-id="crash-claude"]').click();
        await page.locator('.pane:nth-child(1) [data-recovery="primary"]').click();
        await page.waitForFunction(() => (document.querySelector('#session-0') as HTMLElement).dataset.sessionId?.startsWith('claude-'));
        const next = await paneSession(page);
        await page.evaluate(id => (window as any).workbench.setStatus(id, 'running'), next);
        await page.waitForTimeout(1100);
        await page.evaluate(id => (window as any).workbench.setStatus(id, 'exited'), next);
        await page.waitForFunction(() => /terminó al arrancar/.test(document.querySelector('#notice-text')?.textContent ?? ''), undefined, { timeout: 6000 });
        assert.equal(await stored(page), null);
        assert.deepEqual(await page.evaluate(() => (window as any).workbench.links), []);
        assert.deepEqual(await listIds(page, '.session-group-interrupted .session-item'), ['crash-codex', 'crash-claude']);
      });

      await t.test('Pulso inheritance is honest: a summary with more projects and a link that fails are named (Codex ronda 2, 2)', async () => {
        const page = await open({ ...lifecycle, summaryHasMore: true });
        await page.locator('#session-list .session-item[data-session-id="crash-claude"]').click();
        await page.locator('.pane:nth-child(1) [data-recovery="primary"]').click();
        await page.waitForFunction(() => (document.querySelector('#session-0') as HTMLElement).dataset.sessionId?.startsWith('claude-'));
        await confirmRunning(page, await paneSession(page));
        await page.waitForFunction(() => /No se pudo comprobar el vínculo de Pulso en todos los proyectos/.test(document.querySelector('#notice-text')?.textContent ?? ''));
        const other = await open({ ...lifecycle, failLinks: ['p1'], pulsoLinks: [{ sessionId: 'crash-claude', projectId: 'p0', via: 'project' }, { sessionId: 'crash-claude', projectId: 'p1', via: 'project' }] });
        await other.locator('#session-list .session-item[data-session-id="crash-claude"]').click();
        await other.locator('.pane:nth-child(1) [data-recovery="primary"]').click();
        await other.waitForFunction(() => (document.querySelector('#session-0') as HTMLElement).dataset.sessionId?.startsWith('claude-'));
        await confirmRunning(other, await paneSession(other));
        await other.waitForFunction(() => /no se pudo vincular/i.test(document.querySelector('#notice-text')?.textContent ?? ''));
        const text = await other.locator('#notice-text').innerText();
        assert.match(text, /Proyecto sintético 1/); assert.match(text, /no se pudo vincular.*Proyecto sintético 2/i);
        assert.equal(await other.evaluate(() => (window as any).workbench.links.length), 1);
      });

      await t.test('a terminal under its recovery or its open picker is not attended (Codex ronda 2, 4)', async () => {
        const page = await open({ open: 2, closed: 0, projects: 1 });
        await page.locator('.pane:nth-child(1) .xterm').click();
        // The picker of the focused pane covers the terminal: a BEL there is a new alert.
        await page.locator('#session-0').click(); await page.locator('.pane:nth-child(1) .session-picker-search').waitFor();
        await page.evaluate(() => (window as any).workbench.out('open-0', '\u0007'));
        await page.waitForFunction(() => document.querySelector('#session-alerts')?.getAttribute('data-unread') === '1', undefined, { timeout: 4000 });
        await page.keyboard.press('Escape');
        // The recovery overlay covers it too: the process end stays an alert, not consumed by looking.
        const second = await open({ open: 2, closed: 0, projects: 1 });
        await second.locator('.pane:nth-child(1) .xterm').click();
        await second.evaluate(() => (window as any).workbench.setStatus('open-0', 'failed'));
        await second.locator('.pane:nth-child(1) .pane-recovery').waitFor();
        await second.waitForTimeout(1500);
        assert.match(await second.locator('.session-item[data-session-id="open-0"] .session-item-meta').textContent() ?? '', /Sin ver.*Proceso falló/);
      });

      await t.test('a Terminada opens the Historial view: search, copy, back; zero resize entering and leaving', async () => {
        const page = await open({ ...lifecycle, open: 2 });
        await page.locator('#toggle-split').click(); await page.waitForTimeout(400);
        await page.evaluate(() => { const w = (window as any).workbench; w.out('closed-0', 'primera aguja\r\nnada\r\nsegunda AGUJA\r\n'); });
        await page.waitForTimeout(400);
        const panesBefore = [await rect(page, '.pane:nth-child(1) .terminal-host'), await rect(page, '.pane:nth-child(2) .terminal-host')];
        const ids = [await paneSession(page, 1), await paneSession(page, 2)];
        const resizes = await resizeCount(page);
        await page.locator('button[data-filter="closed"]').click();
        await page.locator('#session-list .session-item[data-session-id="closed-0"]').click();
        await page.locator('#history-view').waitFor();
        assert.equal(await page.locator('#panes').isVisible(), false);
        assert.equal(await page.locator('#history-title').innerText(), 'Historial 1');
        assert.match(await page.locator('#history-state').innerText(), /^Terminada · Terminó por su cuenta · solo lectura/, '1.4.4: the header says how it ended');
        assert.equal(await page.locator('#history-terminal .terminal-view').count(), 1);
        assert.deepEqual([await paneSession(page, 1), await paneSession(page, 2)], ids, 'never placed in a pane');
        assert.equal(await focusIn(page), 'history-back');
        await page.locator('#history-search').fill('aguja');
        assert.equal(await page.locator('#history-search-count').innerText(), '1 de 2');
        await page.locator('#history-search').press('Enter');
        assert.equal(await page.locator('#history-search-count').innerText(), '2 de 2');
        await page.evaluate(() => { (window as any).copied = ''; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (v: string) => { (window as any).copied = v; return Promise.resolve(); } } }); });
        await page.locator('#history-copy').click();
        await page.waitForFunction(() => (window as any).copied);
        assert.match(await page.evaluate(() => (window as any).copied), /primera aguja\nnada\nsegunda AGUJA$/);
        assert.equal(await page.locator('#history-continue').isHidden(), true, 'a terminal has no conversation to continue');
        await page.locator('#history-back').click();
        await page.locator('#panes').waitFor();
        await page.waitForTimeout(400);
        assert.deepEqual([await rect(page, '.pane:nth-child(1) .terminal-host'), await rect(page, '.pane:nth-child(2) .terminal-host')], panesBefore, 'the panes come back as they were');
        assert.equal(await resizeCount(page), resizes, 'entering and leaving the view sends no resize');
        assert.notEqual(await focusIn(page), 'body');
        // Escape leaves too.
        await page.locator('#session-list .session-item[data-session-id="old-stop"]').click();
        await page.locator('#history-view').waitFor();
        await page.keyboard.press('Escape');
        await page.locator('#panes').waitFor();
        await page.waitForTimeout(300);
        assert.equal(await resizeCount(page), resizes);
      });

      await t.test('back from Historial, a pane that showed the session (it ended on screen) shows it again (Codex ronda 2, 5)', async () => {
        const page = await open();
        await page.evaluate(() => (window as any).workbench.setStatus('open-0', 'exited'));
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(1) .session-state')?.textContent === 'Proceso cerrado');
        const resizes = await resizeCount(page);
        await page.locator('#open-pulso').click(); await page.locator('#pulso-panel-host').waitFor();
        await page.locator('button[data-filter="closed"]').click();
        await page.locator('#session-list .session-item[data-session-id="open-0"]').click();
        await page.locator('#history-view').waitFor();
        await page.locator('#history-back').click(); await page.locator('#panes').waitFor();
        assert.equal(await paneSession(page), 'open-0');
        await page.waitForTimeout(300);
        assert.equal(await resizeCount(page), resizes);
      });

      await t.test('a session that leaves status closes the Historial view with focus on a real control (Codex ronda 2, 8)', async () => {
        const page = await open();
        await page.locator('button[data-filter="closed"]').click();
        await page.locator('#session-list .session-item[data-session-id="closed-0"]').click();
        await page.locator('#history-view').waitFor();
        assert.equal(await focusIn(page), 'history-back');
        await page.evaluate(() => (window as any).workbench.remove('closed-0'));
        await page.waitForFunction(() => (document.querySelector('#history-view') as HTMLElement).hidden, undefined, { timeout: 5000 });
        assert.notEqual(await focusIn(page), 'body');
      });

      await t.test('Historial says when the saved output is longer than what the view holds; the count tops at 1000+ (Codex ronda 2, 6)', async () => {
        const page = await open();
        await page.evaluate(() => { const lines = ['unicaprimera']; for (let i = 0; i < 8300; i++) lines.push(`linea ${i} x`); (window as any).workbench.out('closed-0', lines.join('\r\n') + '\r\n'); });
        await page.waitForTimeout(1500);
        await page.locator('button[data-filter="closed"]').click();
        await page.locator('#session-list .session-item[data-session-id="closed-0"]').click();
        await page.locator('#history-view').waitFor();
        await page.locator('#history-trimmed').waitFor();
        assert.match(await page.locator('#history-trimmed').innerText(), /Se muestran las últimas \d[\d.]* líneas/);
        await page.locator('#history-search').fill('unicaprimera');
        assert.equal(await page.locator('#history-search-count').innerText(), 'Sin coincidencias en lo que se muestra');
        await page.locator('#history-search').fill('x');
        assert.match(await page.locator('#history-search-count').innerText(), /de 1000\+$/);
      });

      await t.test('a Claude ended with Terminar offers Continuar conversación as a secondary action in the Historial view', async () => {
        const page = await open({ ...lifecycle, bindings: ['stopped-claude'], sessions: [...lifecycle.sessions!, { id: 'stopped-claude', title: 'Claude terminada', kind: 'claude', cwd: '/synthetic/s', status: 'stopped', pid: 50 }] });
        await page.locator('button[data-filter="closed"]').click();
        await page.locator('#session-list .session-item[data-session-id="stopped-claude"]').click();
        const resume = page.locator('#history-continue');
        await resume.waitFor();
        assert.equal(await resume.evaluate(n => n.classList.contains('secondary')), true, 'secondary, not the amber action');
        await resume.click();
        await page.waitForFunction(() => (document.querySelector('#session-0') as HTMLElement).dataset.sessionId?.startsWith('claude-'));
        assert.equal(await page.locator('#history-view').isVisible(), false);
        await confirmRunning(page, await paneSession(page));
        assert.deepEqual(await page.evaluate(() => (window as any).workbench.inputs), []);
      });

      await t.test('an interruption is an alert until it is seen; then it leaves the bell and stays in Interrumpidas', async () => {
        const page = await open({ open: 2, closed: 0, projects: 1, nativeResume: true });
        await page.evaluate(() => (window as any).workbench.setStatus('open-1', 'interrupted'));
        await page.waitForFunction(() => document.querySelector('#session-alerts')?.getAttribute('data-unread') === '1');
        await page.locator('#session-list .session-item[data-session-id="open-1"]').click();
        await page.waitForFunction(() => (document.querySelector('#session-alerts') as HTMLElement).hidden);
        assert.deepEqual(await listIds(page, '.session-group-interrupted .session-item'), ['open-1']);
      });
    });
  }
} finally { await server.close(); }
