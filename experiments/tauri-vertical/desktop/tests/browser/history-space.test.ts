/** Local history space (1.4.1): one notice per threshold (80 %, 95 %, full) with «Liberar espacio…»,
 * also when the window opens over a threshold; the dialog lists only ended sessions, deletes one
 * through the existing confirmation and the fill level follows; a 1.3.x `retention` degrades
 * without errors. Synthetic Tauri boundary; real shell and xterm. From desktop:
 * node --test tests/browser/history-space.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, webkit, type Page } from 'playwright';
import { createServer } from 'vite';
import { installWorkbench, workbenchReady, type WorkbenchOptions } from './workbench-fixture.ts';

const server = await createServer({ configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
await server.listen();
const url = server.resolvedUrls!.local[0];
const MiB = 1024 ** 2;
const at = (rows: number, extra = {}) => ({ outputEncodedBytes: 3 * MiB, maxOutputEncodedBytes: 128 * MiB, eventRows: rows, outputRowLimit: 1000, outputRejected: false, atCapacity: false, ...extra });
const full = () => at(1004, { outputRejected: true, atCapacity: true });
const noticeText = (page: Page) => page.locator('#notice-text').textContent();
/** The notice stays closed for `ms` while status keeps arriving (bounded polling, no single late read). */
async function staysHidden(page: Page, ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until) { assert.equal(await page.locator('#notice').isVisible(), false, 'the notice came back'); await page.waitForTimeout(100); }
}

try {
  for (const engine of [chromium, webkit]) {
    await test(`${engine.name()}: local history space`, async t => {
      const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {});
      t.after(() => browser.close());
      async function open(options: WorkbenchOptions) {
        const page = await browser.newPage({ viewport: { width: 1220, height: 800 } }); t.after(() => page.close());
        const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
        await installWorkbench(page, { projects: 1, ...options }); await workbenchReady(page, url);
        return { page, errors };
      }

      await t.test('opening at 80 %: one notice per threshold, each with «Liberar espacio…»; the live session keeps taking input', async () => {
        const { page, errors } = await open({ open: 1, closed: 1, retention: at(820) });
        await page.waitForFunction(() => /al 82 %/.test(document.querySelector('#notice-text')?.textContent ?? ''));
        assert.match(await noticeText(page) ?? '', /820 de 1000 registros/);
        assert.deepEqual(await page.locator('#notice-actions button').allTextContents(), ['Liberar espacio…']);
        await page.locator('#dismiss-notice').click();
        await staysHidden(page, 2500);
        await page.evaluate(() => (window as any).workbench.setRetention({ outputEncodedBytes: 3 * 1024 ** 2, maxOutputEncodedBytes: 128 * 1024 ** 2, eventRows: 960, outputRowLimit: 1000, outputRejected: false, atCapacity: false }));
        await page.waitForFunction(() => /al 96 %/.test(document.querySelector('#notice-text')?.textContent ?? ''));
        await page.locator('#dismiss-notice').click();
        await page.evaluate(() => (window as any).workbench.setRetention({ outputEncodedBytes: 3 * 1024 ** 2, maxOutputEncodedBytes: 128 * 1024 ** 2, eventRows: 1004, outputRowLimit: 1000, outputRejected: true, atCapacity: true }));
        await page.waitForFunction(() => document.querySelector('#notice-text')?.textContent?.startsWith('El historial local está lleno.'));
        assert.equal(await page.locator('#notice').evaluate(n => n.classList.contains('error')), true);
        assert.deepEqual(await page.locator('#notice-actions button').allTextContents(), ['Liberar espacio…']);
        await page.locator('#dismiss-notice').click();
        await staysHidden(page, 2000);
        // Not an attention cause: the bell and «te necesita» stay as they were.
        assert.equal(await page.locator('#session-alerts').isVisible(), false);
        assert.equal(await page.locator('#status-needs').isVisible(), false);
        await page.locator('.pane:nth-child(1) .xterm-helper-textarea').focus();
        await page.keyboard.type('ls');
        await page.waitForFunction(() => (window as any).workbench.inputs.map((i: any) => i.data).join('') === 'ls');
        assert.deepEqual(errors, []);
      });

      await t.test('opening full with low bytes: the full notice first; «Liberar espacio…» lists only ended sessions, confirms and updates the level', async () => {
        const out = (sessionId: string) => ({ sessionId, kind: 'output', data: btoa('x'.repeat(30)) });
        const { page, errors } = await open({ open: 1, closed: 2, purgeConfirms: true, retention: full(),
          sessions: [{ id: 'unconfirmed-0', title: 'Sin confirmar', kind: 'claude', cwd: '/synthetic/u', status: 'needs_attention' }],
          history: [out('closed-1'), out('closed-0'), out('closed-0'), out('open-0'), out('closed-0'), out('unconfirmed-0')] });
        await page.waitForFunction(() => document.querySelector('#notice-text')?.textContent?.startsWith('El historial local está lleno. Tus sesiones siguen funcionando'));
        await page.locator('#notice-actions button', { hasText: 'Liberar espacio…' }).click();
        await page.locator('#free-space-dialog[open]').waitFor();
        await page.waitForFunction(() => !document.querySelector('#free-space-status')?.textContent);
        const rows = () => page.locator('#free-space-list [data-session-id]').evaluateAll(nodes => nodes.filter(n => n.tagName === 'LI').map(n => [n.getAttribute('data-session-id'), n.querySelector('.free-space-amount')?.textContent]));
        assert.deepEqual(await rows(), [['closed-0', 'Libera 3 registros · < 0,1 MiB'], ['closed-1', 'Libera 1 registro · < 0,1 MiB']], 'ended sessions only, largest first');
        assert.match(await page.locator('#free-space-fill').textContent() ?? '', /^Historial local: lleno \(1004 de 1000 registros/);
        await page.locator('#free-space-list button[data-session-id="closed-0"]').click();
        await page.waitForFunction(() => (window as any).workbench.native.some((n: any) => Array.isArray(n) && n[0] === 'confirm_history' && n[1] === 'purge_history' && n[2] === 'closed-0'));
        // 1001 of 1000 records is still over the limit: the next output would be rejected, so it stays «lleno».
        await page.waitForFunction(() => /^Historial local: lleno \(1001 de 1000 registros/.test(document.querySelector('#free-space-fill')?.textContent ?? ''));
        await page.waitForFunction(() => document.querySelector('#free-space-list li[data-session-id="closed-0"] .free-space-amount')?.textContent === 'Sin salida guardada');
        assert.equal(await page.locator('#free-space-list button[data-session-id="closed-0"]').isDisabled(), true);
        assert.equal(await page.locator('#free-space-list button[data-session-id="closed-1"]').isDisabled(), false);
        const confirms = await page.evaluate(() => (window as any).workbench.native.filter((n: any) => Array.isArray(n) && n[0] === 'confirm_history').length);
        assert.equal(confirms, 1, 'one confirmation per deletion, nothing in bulk');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('#free-space-dialog[open]'));
        assert.deepEqual(errors, []);
      });

      await t.test('a runner with historyUsageVersion: the list is filled from one read, not by paging the whole history', async () => {
        const out = (sessionId: string) => ({ sessionId, kind: 'output', data: btoa('x'.repeat(30)) });
        const { page, errors } = await open({ open: 1, closed: 2, historyUsage: true, retention: full(),
          history: [...Array.from({ length: 600 }, () => out('closed-0')), out('closed-1'), out('open-0')] });
        await page.waitForFunction(() => document.querySelector('#notice-text')?.textContent?.startsWith('El historial local está lleno'));
        const before = await page.evaluate(() => (window as any).workbench.calls.filter((op: string) => op === 'events').length);
        await page.locator('#notice-actions button', { hasText: 'Liberar espacio…' }).click();
        await page.locator('#free-space-dialog[open]').waitFor();
        await page.waitForFunction(() => /^Libera 600 registros/.test(document.querySelector('#free-space-list li[data-session-id="closed-0"] .free-space-amount')?.textContent ?? ''));
        assert.match(await page.locator('#free-space-list li[data-session-id="closed-1"] .free-space-amount').textContent() ?? '', /^Libera 1 registro/);
        assert.equal(await page.locator('#free-space-list li').first().getAttribute('data-session-id'), 'closed-0', 'the biggest first');
        const calls = await page.evaluate(() => (window as any).workbench.calls as string[]);
        assert.equal(calls.filter(op => op === 'history_usage').length, 1);
        // The window's own cursor may read a page while the dialog is open; counting 600 rows would need three more.
        assert.ok(calls.filter(op => op === 'events').length - before <= 1, 'no paging of the stored history');
        assert.deepEqual(errors, []);
      });

      await t.test('Configuración and Uso y recursos show the level and open «Liberar espacio…»', async () => {
        const { page, errors } = await open({ open: 1, closed: 1, retention: at(500, { outputEncodedBytes: 22.6 * MiB }) });
        await page.locator('#open-settings').click();
        await page.waitForFunction(() => document.querySelector('dialog.settings-dialog')?.getAttribute('aria-busy') === 'false');
        assert.equal(await page.locator('#storage-usage').textContent(), 'Historial local: 50 % lleno (500 de 1000 registros · 22,6 MiB de 128 MiB).');
        assert.match(await page.locator('#storage-usage-meaning').textContent() ?? '', /no se guarda/);
        await page.locator('#settings-free-space').click();
        await page.locator('#free-space-dialog[open]').waitFor();
        await page.locator('#free-space-dialog .dialog-footer button').click();
        await page.waitForFunction(() => document.activeElement?.id === 'settings-free-space');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog.settings-dialog[open]'));
        await page.locator('#open-telemetry').click();
        await page.locator('#telemetry-dialog[open]').waitFor();
        await page.waitForFunction(() => document.querySelector('#telemetry-history-line')?.textContent?.startsWith('Historial local: 50 % lleno'));
        await page.locator('.telemetry-free-space').click();
        await page.locator('#free-space-dialog[open]').waitFor();
        assert.equal(await page.locator('#notice').isVisible(), false, 'below 80 % there is no notice');
        assert.deepEqual(errors, []);
      });

      await t.test('the runner frees space on its own: «Se liberó…» once per pass, the full notice goes, the switch in Configuración', async () => {
        const { page, errors } = await open({ open: 1, closed: 2, historyAutoPurge: true, retention: full() });
        await page.waitForFunction(() => document.querySelector('#notice-text')?.textContent?.startsWith('El historial local está lleno.'));
        const freed = (revision: number, sessions: number) => page.evaluate(([revision, sessions]) => (window as any).workbench.setRetention({ outputEncodedBytes: 3 * 1024 ** 2, maxOutputEncodedBytes: 128 * 1024 ** 2, eventRows: 400, outputRowLimit: 1000, outputRejected: false, atCapacity: false, automaticPurge: true, automaticPurgeLast: { revision, sessions } }), [revision, sessions]);
        await freed(1, 1);
        await page.waitForFunction(() => document.querySelector('#notice-text')?.textContent?.startsWith('Se liberó la salida guardada de 1 sesión terminada'));
        assert.equal(await page.locator('#notice').evaluate(n => n.classList.contains('error')), false, 'the stale «lleno» error was replaced');
        await page.locator('#dismiss-notice').click();
        await staysHidden(page, 2000);
        await freed(2, 3);
        await page.waitForFunction(() => document.querySelector('#notice-text')?.textContent?.startsWith('Se liberó la salida guardada de 3 sesiones terminadas'));
        // The switch: on, applied at once through its own RPC.
        await page.locator('#dismiss-notice').click();
        await page.locator('#open-settings').click();
        await page.waitForFunction(() => document.querySelector('dialog.settings-dialog')?.getAttribute('aria-busy') === 'false');
        const toggle = page.getByLabel('Borrar automáticamente la salida guardada de sesiones terminadas');
        assert.equal(await toggle.isChecked(), true);
        assert.equal(await toggle.isDisabled(), false);
        await toggle.uncheck();
        await page.waitForFunction(() => (window as any).workbench.native.some((n: any) => Array.isArray(n) && n[0] === 'set_history_auto_purge' && n[1] === false));
        assert.equal(await toggle.isChecked(), false);
        assert.deepEqual(errors, []);
        // A 1.4.0 runner: the switch is there, disabled, and says why.
        const old = await open({ open: 1, closed: 1 });
        await old.page.locator('#open-settings').click();
        await old.page.waitForFunction(() => document.querySelector('dialog.settings-dialog')?.getAttribute('aria-busy') === 'false');
        assert.equal(await old.page.getByLabel('Borrar automáticamente la salida guardada de sesiones terminadas').isDisabled(), true);
        assert.equal(await old.page.getByText('No disponible con este runner.').isVisible(), true);
        assert.deepEqual(old.errors, []);
      });

      await t.test('freed but still over a threshold: one notice says both, «Se liberó…» is not lost', async () => {
        const { page, errors } = await open({ open: 1, closed: 2, historyAutoPurge: true, retention: at(500) });
        await page.waitForFunction(() => !!document.querySelector('#storage-usage'));
        await page.evaluate(() => (window as any).workbench.setRetention({ outputEncodedBytes: 3 * 1024 ** 2, maxOutputEncodedBytes: 128 * 1024 ** 2, eventRows: 960, outputRowLimit: 1000, outputRejected: false, atCapacity: false, automaticPurge: true, automaticPurgeLast: { revision: 1, sessions: 1 } }));
        await page.waitForFunction(() => /^Se liberó la salida guardada de 1 sesión terminada/.test(document.querySelector('#notice-text')?.textContent ?? ''));
        assert.match(await noticeText(page) ?? '', /El historial local está al 96 %/);
        assert.deepEqual(await page.locator('#notice-actions button').allTextContents(), ['Liberar espacio…']);
        await page.locator('#dismiss-notice').click();
        await staysHidden(page, 2000);
        // Still full after a pass: the full notice carries it too.
        await page.evaluate(() => (window as any).workbench.setRetention({ outputEncodedBytes: 3 * 1024 ** 2, maxOutputEncodedBytes: 128 * 1024 ** 2, eventRows: 1004, outputRowLimit: 1000, outputRejected: true, atCapacity: true, automaticPurge: true, automaticPurgeLast: { revision: 2, sessions: 2 } }));
        await page.waitForFunction(() => /^Se liberó la salida guardada de 2 sesiones terminadas.*El historial local está lleno\./.test(document.querySelector('#notice-text')?.textContent ?? ''));
        assert.equal(await page.locator('#notice').evaluate(n => n.classList.contains('error')), true);
        // Once below the thresholds the threshold part is stale: only «Se liberó…» stays.
        await page.evaluate(() => (window as any).workbench.setRetention({ outputEncodedBytes: 3 * 1024 ** 2, maxOutputEncodedBytes: 128 * 1024 ** 2, eventRows: 300, outputRowLimit: 1000, outputRejected: false, atCapacity: false, automaticPurge: true, automaticPurgeLast: { revision: 2, sessions: 2 } }));
        await page.waitForFunction(() => !/El historial local está/.test(document.querySelector('#notice-text')?.textContent ?? ''));
        assert.match(await noticeText(page) ?? '', /^Se liberó la salida guardada de 2 sesiones terminadas[^]*archivos\.$/);
        assert.equal(await page.locator('#notice').evaluate(n => n.classList.contains('error')), false);
        assert.deepEqual(await page.locator('#notice-actions button').allTextContents(), []);
        assert.deepEqual(errors, []);
      });

      await t.test('a 1.3.x runner: missing keys are left out, nothing breaks; without retention it says so', async () => {
        const legacy = await open({ open: 1, closed: 1, runnerVersion: '1.3.3', retention: { outputEncodedBytes: 104 * MiB, maxOutputEncodedBytes: 128 * MiB, eventRows: 7, atCapacity: false } });
        await legacy.page.waitForFunction(() => /al 81 %/.test(document.querySelector('#notice-text')?.textContent ?? ''));
        assert.match(await noticeText(legacy.page) ?? '', /\(104 MiB de 128 MiB\)/);
        await legacy.page.locator('#notice-actions button').click();
        await legacy.page.locator('#free-space-dialog[open]').waitFor();
        await legacy.page.waitForFunction(() => document.querySelector('#free-space-list li[data-session-id="closed-0"] .free-space-amount')?.textContent === 'Sin salida guardada');
        assert.equal(await legacy.page.locator('#free-space-fill').textContent(), 'Historial local: 81 % lleno (104 MiB de 128 MiB).');
        assert.deepEqual(legacy.errors, []);
        const none = await open({ open: 1, closed: 1, runnerVersion: '1.3.3' });
        await none.page.locator('#open-settings').click();
        await none.page.waitForFunction(() => document.querySelector('dialog.settings-dialog')?.getAttribute('aria-busy') === 'false');
        assert.equal(await none.page.locator('#storage-usage').textContent(), 'Historial local: este runner no informa su uso.');
        assert.equal(await none.page.locator('#settings-free-space').isDisabled(), false);
        assert.equal(await none.page.locator('#notice').isVisible(), false);
        assert.deepEqual(none.errors, []);
      });
    });
  }
} finally { await server.close(); }
