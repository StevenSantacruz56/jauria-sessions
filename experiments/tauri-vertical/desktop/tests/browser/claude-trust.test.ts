import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { createServer } from 'vite';
import { installWorkbench, workbenchReady } from './workbench-fixture.ts';

const server = await createServer({ configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
await server.listen();
const url = server.resolvedUrls!.local[0];
try {
  for (const engine of [chromium, webkit]) {
    await test(`${engine.name()}: Claude folder trust warning`, async t => {
      const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {}); t.after(() => browser.close());
      const page = await browser.newPage(); t.after(() => page.close());
      await installWorkbench(page, { claudeTrust: { '/synthetic/open-0': 'untrusted', '/synthetic-home': 'untrusted' } });
      await workbenchReady(page, url);
      await page.locator('.pane:nth-child(1) .pane-claude-trust').getByText('Claude no confía en esta carpeta; su statusLine puede no funcionar.').waitFor();
      await page.locator('#new-session').click();
      await page.locator('#new-claude-trust').getByText('Claude no confía en esta carpeta; su statusLine puede no funcionar.').waitFor();
      await page.locator('#start-session').click();
      await page.locator('#new-session-dialog[open]').waitFor({ state: 'detached' });
      const calls = await page.evaluate(() => (window as any).workbench.calls.filter((op: string) => op === 'start').length);
      assert.equal(calls, 1);
      assert.doesNotMatch(await page.locator('#new-claude-trust').textContent() ?? '', /projects|hasTrustDialogAccepted|\{/);
    });
    await test(`${engine.name()}: unconfirmed trust does not accuse Claude`, async t => {
      const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {}); t.after(() => browser.close());
      const page = await browser.newPage(); t.after(() => page.close());
      await installWorkbench(page, { claudeTrust: { '/synthetic/open-0': 'trusted', '/synthetic-home': 'unknown' } });
      await workbenchReady(page, url);
      assert.equal(await page.locator('.pane:nth-child(1) .pane-claude-trust').isHidden(), true);
      await page.locator('#new-session').click();
      await page.locator('#new-claude-trust').getByText(/No se pudo confirmar la confianza/).waitFor();
      await page.locator('input[name=provider][value=terminal]').check();
      assert.equal(await page.locator('#new-claude-trust').isHidden(), true);
    });
    await test(`${engine.name()}: pending trust read does not block starting Claude`, async t => {
      const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {}); t.after(() => browser.close());
      const page = await browser.newPage(); t.after(() => page.close());
      await installWorkbench(page);
      await workbenchReady(page, url);
      await page.evaluate(() => (window as any).workbench.holdClaudeTrust('/synthetic-home'));
      await page.locator('#new-session').click();
      await page.locator('#start-session').click();
      await page.locator('#new-session-dialog[open]').waitFor({ state: 'detached', timeout: 5000 });
      assert.equal(await page.evaluate(() => (window as any).workbench.calls.filter((op: string) => op === 'start').length), 1);
    });
    await test(`${engine.name()}: visible Claude trust updates after returning to folder`, async t => {
      const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {}); t.after(() => browser.close());
      const page = await browser.newPage(); t.after(() => page.close());
      await installWorkbench(page, { claudeTrust: { '/synthetic/open-0': 'untrusted', '/synthetic-home': 'untrusted' } });
      await workbenchReady(page, url);
      const warning = page.locator('.pane:nth-child(1) .pane-claude-trust');
      await warning.getByText('Claude no confía en esta carpeta; su statusLine puede no funcionar.').waitFor();
      await page.evaluate(() => (window as any).workbench.setClaudeTrust('/synthetic/open-0', 'trusted'));
      await page.locator('#session-list [data-session-id="open-1"]').click();
      await page.locator('#session-list [data-session-id="open-0"]').click();
      await warning.waitFor({ state: 'hidden' });
      await page.evaluate(() => (window as any).workbench.setClaudeTrust('/synthetic/open-0', 'untrusted'));
      await page.locator('#session-list [data-session-id="open-1"]').click();
      await page.locator('#session-list [data-session-id="open-0"]').click();
      await warning.getByText('Claude no confía en esta carpeta; su statusLine puede no funcionar.').waitFor();
      await page.locator('#new-session').click();
      await page.locator('#new-claude-trust').getByText('Claude no confía en esta carpeta; su statusLine puede no funcionar.').waitFor();
      await page.locator('#cancel-session').click();
      await page.evaluate(() => (window as any).workbench.setClaudeTrust('/synthetic-home', 'trusted'));
      await page.locator('#new-session').click();
      await page.locator('#new-claude-trust').waitFor({ state: 'hidden' });
    });
  }
} finally { await server.close(); }
