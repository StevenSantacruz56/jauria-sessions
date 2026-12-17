/** Hiding top-bar tabs (1.4.3). «×» takes a tab off the bar without
 * selecting it or touching the session (nothing reaches the runner); a pane
 * that showed it takes the neighbour tab or its empty state; the tab comes back
 * when the session is chosen in the sidebar or starts asking for the person;
 * the choice survives a reload and forgets sessions the runner no longer
 * lists. Synthetic Tauri boundary; real shell and xterm.
 * From desktop: node --test tests/browser/session-tabs.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, webkit, type Page } from 'playwright';
import { createServer } from 'vite';
import { installWorkbench, workbenchReady } from './workbench-fixture.ts';

const server = await createServer({ configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
await server.listen();
const url = server.resolvedUrls!.local[0];
const KEY = 'jauria:hidden-tabs:/synthetic-profile';
const paneSession = (page: Page, pane = 1) => page.evaluate(pane => (document.querySelector(`#session-${pane - 1}`) as HTMLElement).dataset.sessionId ?? '', pane);
const tabs = (page: Page) => page.locator('#session-tabs .session-tab').evaluateAll(n => n.map(b => (b as HTMLElement).dataset.sessionId));
const current = (page: Page) => page.evaluate(() => (document.querySelector('#session-tabs .session-tab-select[aria-current="true"]')?.closest('.session-tab') as HTMLElement | null)?.dataset.sessionId ?? null);
const close = (id: string) => `#session-tabs .session-tab[data-session-id="${id}"] .session-tab-close`;
const stored = (page: Page) => page.evaluate(key => localStorage.getItem(key), KEY);
const stops = (page: Page) => page.evaluate(() => (window as any).workbench.native.filter((c: any) => c[0] === 'stop').length as number);

try {
  for (const engine of [chromium, webkit]) {
    await test(`${engine.name()}: hiding session tabs`, async t => {
      const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {});
      t.after(() => browser.close());
      async function open(openCount = 3) {
        const page = await browser.newPage({ viewport: { width: 1220, height: 800 } }); t.after(() => page.close());
        await installWorkbench(page, { open: openCount, closed: 1, projects: 1 }); await workbenchReady(page, url); return page;
      }

      await t.test('«×» hides another tab without selecting it or ending its session; it stays in the sidebar', async () => {
        const page = await open();
        assert.deepEqual(await tabs(page), ['open-0', 'open-1', 'open-2']);
        assert.equal(await current(page), 'open-0');
        const button = page.locator(close('open-1'));
        assert.equal(await button.getAttribute('aria-label'), 'Ocultar pestaña de Sesión abierta 2');
        assert.equal(await button.getAttribute('title'), 'Ocultar pestaña (la sesión sigue abierta)');
        assert.equal(await page.locator('#session-tabs button.session-tab-select button, #session-tabs button button').count(), 0, 'no button inside a button');
        // Visible on the current tab, hidden on another until the pointer is over it.
        const opacity = (selector: string) => page.locator(selector).evaluate(n => getComputedStyle(n).opacity);
        assert.equal(await opacity(close('open-0')), '1'); assert.equal(await opacity(close('open-2')), '0');
        await button.click();
        await page.waitForFunction(() => !document.querySelector('#session-tabs [data-session-id="open-1"]'));
        assert.deepEqual(await tabs(page), ['open-0', 'open-2']);
        assert.equal(await paneSession(page), 'open-0', 'the pane keeps its session');
        assert.equal(await current(page), 'open-0', 'the hidden tab was not selected');
        assert.equal(await stops(page), 0, 'nothing reached the runner');
        assert.equal(await page.locator('#session-list [data-session-id="open-1"]').count(), 1, 'the session stays in the sidebar');
        assert.deepEqual(JSON.parse((await stored(page))!), { schemaVersion: 1, ids: ['open-1'] });
        assert.deepEqual(await page.evaluate(() => (window as any).workbench.inputs), []);
      });

      await t.test('hiding the tab on screen moves the pane to the neighbour, then to the empty state', async () => {
        const page = await open(2);
        await page.locator(close('open-0')).click();
        await page.waitForFunction(() => (document.querySelector('#session-0') as HTMLElement).dataset.sessionId === 'open-1');
        assert.deepEqual(await tabs(page), ['open-1']);
        assert.equal(await current(page), 'open-1');
        await page.locator(close('open-1')).click();
        await page.waitForFunction(() => !(document.querySelector('#welcome') as HTMLElement).hidden);
        assert.deepEqual(await tabs(page), []);
        assert.equal(await paneSession(page), '');
        assert.equal(await stops(page), 0);
        assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'BODY', 'focus never falls to body');
      });

      await t.test('choosing a hidden session in the sidebar brings its tab back', async () => {
        const page = await open();
        await page.locator(close('open-2')).click();
        await page.waitForFunction(() => !document.querySelector('#session-tabs [data-session-id="open-2"]'));
        await page.locator('#session-list [data-session-id="open-2"]').click();
        await page.waitForFunction(() => !!document.querySelector('#session-tabs [data-session-id="open-2"]'));
        assert.deepEqual(await tabs(page), ['open-0', 'open-1', 'open-2']);
        assert.equal(await paneSession(page), 'open-2');
        assert.equal(await current(page), 'open-2');
        assert.equal(await stored(page), null, 'nothing hidden is left stored');
      });

      await t.test('a hidden session that starts asking for the person gets its tab back', async () => {
        const page = await open();
        await page.locator(close('open-1')).click();
        await page.waitForFunction(() => !document.querySelector('#session-tabs [data-session-id="open-1"]'));
        await page.evaluate(() => (window as any).workbench.out('open-1', '\u001b]7501;state=blocked\u0007'));
        await page.waitForFunction(() => !!document.querySelector('#session-tabs [data-session-id="open-1"]'), null, { timeout: 10000 });
        assert.equal(await paneSession(page), 'open-0', 'it comes back to the bar, not to the pane');
      });

      await t.test('hidden tabs survive a reload; ids the runner no longer lists are forgotten', async () => {
        const page = await open();
        await page.locator(close('open-2')).click();
        await page.waitForFunction(() => !document.querySelector('#session-tabs [data-session-id="open-2"]'));
        await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ schemaVersion: 1, ids: ['gone', 'open-2'] })), KEY);
        await page.reload();
        await page.waitForFunction(() => document.querySelector('#connection-state')?.textContent === 'Conectado');
        await page.waitForTimeout(500);
        assert.deepEqual(await tabs(page), ['open-0', 'open-1']);
        assert.deepEqual(JSON.parse((await stored(page))!), { schemaVersion: 1, ids: ['open-2'] });
        assert.equal(await page.locator('#session-list [data-session-id="open-2"]').count(), 1);
      });

      await t.test('a window that opens with its first session hidden shows the next one, without bringing it back', async () => {
        const page = await browser.newPage({ viewport: { width: 1220, height: 800 } }); t.after(() => page.close());
        await installWorkbench(page, { open: 2, closed: 1, projects: 1 });
        await page.addInitScript(key => localStorage.setItem(key, JSON.stringify({ schemaVersion: 1, ids: ['open-0'] })), KEY);
        await workbenchReady(page, url);
        assert.equal(await paneSession(page), 'open-1');
        assert.deepEqual(await tabs(page), ['open-1']);
      });

      await t.test('keyboard: «×» is reachable and focus stays in the bar on the next tab', async () => {
        const page = await open();
        await page.locator(close('open-1')).focus();
        assert.equal(await page.locator(close('open-1')).evaluate(n => getComputedStyle(n).opacity), '1', 'visible with keyboard focus');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('#session-tabs [data-session-id="open-1"]'));
        assert.equal(await page.evaluate(() => (document.activeElement?.closest('.session-tab') as HTMLElement | null)?.dataset.sessionId), 'open-2');
        assert.equal(await paneSession(page), 'open-0');
      });

      await t.test('a repaint between press and release does not swallow the click on «×» (WebKit drops a click whose content was rewritten)', async () => {
        const page = await open();
        const box = (await page.locator(close('open-2')).boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
        // A status poll, window blur and new activity on that very tab while the pointer is held.
        await page.evaluate(() => { (window as any).workbench.out('open-2', '\u001b]7501;state=working\u0007'); window.dispatchEvent(new Event('blur')); });
        await page.waitForTimeout(300);
        await page.mouse.up();
        await page.waitForFunction(() => !document.querySelector('#session-tabs [data-session-id="open-2"]'), null, { timeout: 5000 });
        assert.equal(await paneSession(page), 'open-0');
        assert.equal(await stops(page), 0);
      });
    });
  }
} finally {
  await server.close();
}
