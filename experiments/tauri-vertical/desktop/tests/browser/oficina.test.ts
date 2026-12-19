import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { createServer } from 'vite';
import { installWorkbench, workbenchReady } from './workbench-fixture.ts';

for (const engine of [chromium, webkit]) {
  test(`${engine.name()} · La Oficina en el banco de sesiones`, async t => {
    const server = await createServer({ configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
    await server.listen();
    t.after(() => server.close());
    const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {});
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1320, height: 900 }, reducedMotion: 'no-preference' });
    await installWorkbench(page, { open: 2 });
    // Count actual sprite draws independently of the app's scheduler and xterm.
    await page.addInitScript(() => {
      const original = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function(this: CanvasRenderingContext2D, ...args: any[]) {
        if (this.canvas.closest('#office')) {
          const data = this.canvas.dataset;
          data.draws = String(Number(data.draws || 0) + 1);
          if (args[0].src?.includes('02-gato-gris-azul')) data.billie = args.slice(1,3).join(',');
        }
        Reflect.apply(original, this, args);
      };
    });
    await workbenchReady(page, server.resolvedUrls!.local[0]);
    const canvas = page.locator('#office canvas');
    const scenario = page.locator('#office select');
    const details = page.locator('.office-details');
    const draws = () => canvas.getAttribute('data-draws');
    async function walking() {
      const initial = Number(await draws());
      // Two sprites per paint. Require two more frames beyond the synchronous repaint.
      await page.waitForFunction(n => Number(document.querySelector<HTMLCanvasElement>('#office canvas')?.dataset.draws) >= n + 4,
        initial, { timeout: 2000 });
    }
    async function quiet() {
      await page.locator('#office canvas[data-idle="true"]').waitFor({ state: 'attached', timeout: 2000 });
      const before = await draws();
      assert.ok(Number(before) >= 2);
      await page.waitForTimeout(500);
      assert.equal(await draws(), before);
      assert.equal(await canvas.getAttribute('data-idle'), 'true');
    }
    const billie = page.getByRole('button', { name: 'Ficha de Billie' });
    for (const focusSelector of [false, true]) {
      for (const key of ['Meta+n', 'Meta+k']) {
        await page.click('#open-office');
        await billie.waitFor();
        assert.ok(await billie.evaluate(el => el === document.activeElement));
        if (focusSelector) {
          await scenario.focus();
          assert.ok(await scenario.evaluate(el => el === document.activeElement));
        }
        await page.keyboard.press(key);
        if (key === 'Meta+n') {
          await page.locator('#new-session-dialog[open]').waitFor();
        } else {
          await page.locator('#session-search:focus').waitFor();
          await page.keyboard.type('nk');
          assert.equal(await page.locator('#session-search').inputValue(), 'nk');
        }
        await page.keyboard.press('Escape');
        await page.locator('#new-session-dialog[open], #session-search:focus').waitFor({ state: 'detached' });
        await page.click('#open-office');
        await canvas.waitFor({ state: 'hidden' });
      }
    }
    await page.click('#open-office');
    await page.waitForSelector('#office canvas[data-draws]');
    const states = await page.locator('.office-state button').allTextContents();
    assert.match(states[0], /Billie.*Esperando checks/);
    assert.match(states[1], /Magnus.*Esperando persona/);
    assert.equal(await canvas.evaluate(c => c.clientWidth % 480), 0);
    await quiet();
    await billie.click();
    assert.match(await details.innerText(), /Billie Aduanero/);
    assert.equal(await canvas.getAttribute('data-billie'), '64,128');
    await page.getByRole('button', { name: 'Ficha de Magnus' }).press('Enter');
    assert.match(await details.innerText(), /Bot de soporte/);
    await page.getByRole('button', { name: 'Documentos de Aduana' }).click();
    assert.deepEqual(await details.locator('li').allTextContents(), ['Esperando checks · 3', 'Por ejecutar · 1']);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await scenario.selectOption('work');
    await page.waitForSelector('#office canvas[data-billie="0,128"]');
    await quiet();
    await scenario.selectOption('success');
    assert.match(await page.locator('.office-state').innerText(), /PR aprobado/);
    await quiet();
    assert.equal(await canvas.getAttribute('data-billie'), '0,128');
    await scenario.selectOption('mixed');
    await billie.click();
    assert.match(await details.innerText(), /Billie Aduanero/);
    await quiet();
    assert.equal(await canvas.getAttribute('data-billie'), '0,128');
    await scenario.selectOption('stale');
    assert.match(await page.locator('.office-state').innerText(), /Sin señal.*15:10/);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await scenario.selectOption('work');
    await walking();
    await page.locator('.session-tab-select').first().click();
    assert.equal(await canvas.isVisible(), false);
    await quiet();
    await page.click('#open-command-palette');
    await page.locator('.command-palette-search').fill('La Oficina');
    await page.keyboard.press('Enter');
    await canvas.waitFor();
    await walking();
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await quiet();
    await page.evaluate(() => {
      Reflect.deleteProperty(document, 'hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await walking();
  });
}
