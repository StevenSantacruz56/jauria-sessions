import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { createServer } from 'vite';
import { installWorkbench, workbenchReady } from './workbench-fixture.ts';

for (const engine of [chromium, webkit]) {
  test(`${engine.name()} · autorización humana, revocación y compatibilidad`, async t => {
    const server = await createServer({ configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
    await server.listen();
    t.after(() => server.close());
    const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {});
    t.after(() => browser.close());
    for (const orchestration of [{}, { version: 1, omitRevision: true }, { version: 1 }]) {
      const page = await browser.newPage();
      await installWorkbench(page, { open: 1, closed: 0, orchestration });
      await workbenchReady(page, server.resolvedUrls!.local[0]);
      const menu = page.locator('.pane:visible .pane-menu summary').first();
      const toggle = page.locator('.pane:visible [data-action="orchestration"]').first();
      await menu.click();
      const calls = () => page.evaluate(() => (window as any).orchestrationFixture.calls as string[]);
      if (!orchestration.version || orchestration.omitRevision) {
        assert.equal(await toggle.isHidden(), true);
        assert.deepEqual((await calls()).filter(op => op.startsWith('orchestration_')), []);
      } else {
        await toggle.waitFor({ state: 'visible' });
        await toggle.evaluate(el => (el as HTMLButtonElement).click());
        assert.ok(!(await calls()).includes('orchestration_set'));
        await toggle.click();
        await page.waitForFunction(() => document.querySelector('#notice')?.textContent?.includes('cancelada'));
        await page.evaluate(() => { (window as any).orchestrationFixture.confirm = true; });
        await menu.click(); await toggle.click();
        await page.locator('.session-item[data-orchestration="root"]').waitFor();
        await menu.click();
        assert.match(await toggle.innerText(), /Revocar/);
        await toggle.click();
        await page.locator('.session-item[data-orchestration="root"]').waitFor({ state: 'detached' });
        const log = await calls();
        assert.equal(log.filter(op => op === 'orchestration_set').length, 3);
        assert.deepEqual(log.filter(op => ['input','codex_turn','codex_permission','confirm_codex_permission','interrupt','codex_interrupt'].includes(op)), []);
      }
      await page.close();
    }
  });
}
