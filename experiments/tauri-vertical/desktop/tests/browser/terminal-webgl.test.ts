/** WebGL renderer for the terminals on screen (1.4.3). A shown terminal draws
 * with @xterm/addon-webgl (a canvas, no .xterm-rows), and the box-drawing rows
 * of a Claude Code table join: the vertical stroke of ┼ touches the │ below it
 * with no gap (pixels). Without WebGL2, or after its context is lost, the same
 * terminal is back on the DOM renderer and keeps working. Opening and closing
 * many views never keeps more than the shown contexts alive: every WebGL2
 * context the page creates is counted and must be released (lost) once hidden.
 * Configuración switches to DOM at once. Synthetic Tauri boundary; real shell,
 * xterm and addon. Playwright WebKit is not WKWebView: the native app is
 * not checked here.
 * From desktop: node --test tests/browser/terminal-webgl.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, webkit, type Page } from 'playwright';
import { createServer } from 'vite';
import { installWorkbench, resizeCount, workbenchReady } from './workbench-fixture.ts';

const server = await createServer({ configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
await server.listen();
const url = server.resolvedUrls!.local[0];

/** Counts every WebGL2 context of the page; `noWebgl` makes WebGL2 unavailable. */
async function countContexts(page: Page, noWebgl = false) {
  await page.addInitScript(noWebgl => {
    const w = window as any; w.webglContexts = [] as WebGL2RenderingContext[];
    const original = HTMLCanvasElement.prototype.getContext;
    (HTMLCanvasElement.prototype as any).getContext = function (this: HTMLCanvasElement, kind: string, ...rest: any[]) {
      if (kind === 'webgl2' && noWebgl) return null;
      const context = (original as any).call(this, kind, ...rest);
      if (kind === 'webgl2' && context && !w.webglContexts.includes(context)) w.webglContexts.push(context);
      return context;
    };
  }, noWebgl);
}
const liveContexts = (page: Page) => page.evaluate(() => ((window as any).webglContexts as WebGL2RenderingContext[]).filter(gl => !gl.isContextLost()).length);
const dataset = (page: Page) => page.evaluate(() => { const d = (document.querySelector('#workbench') as HTMLElement).dataset; return { live: Number(d.webglTerminals ?? 0), state: d.terminalRenderer ?? '' }; });
const renderer = (page: Page, root: string) => page.evaluate(root => {
  const screen = document.querySelector(`${root} .xterm-screen`);
  if (!screen) return 'none';
  const webgl = Array.from(screen.querySelectorAll('canvas')).some(c => { const gl = (c as HTMLCanvasElement).getContext('webgl2'); return !!gl && !gl.isContextLost(); });
  return webgl ? 'webgl' : screen.querySelector('.xterm-rows') ? 'dom' : 'none';
}, root);
const paneText = (page: Page) => page.evaluate(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent ?? '');
const table = '\x1b[2J\x1b[H├──┼──┤\r\n│  │  │\r\n├──┼──┤\r\n';

/**
 * The vertical stroke through the ┼ of cell (row 0, col 3), the │ of row 1 and
 * the ┼ of row 2, pixel row by pixel row, at the screen's real scale: where it
 * is (brightest x in the cell) and how bright it is, leaving out the rows of
 * the horizontal ─. A continuous line
 * keeps the same x and brightness; the DOM renderer leaves dimmer seams at the
 * row boundaries (measured at 2x: 83 % in Chrome, 86 % in WebKit).
 */
async function verticalStroke(page: Page): Promise<{ rows: number; xs: number[]; weakest: number; seams: number[] }> {
  const box = (await page.locator('.pane:nth-child(1) .xterm-screen').boundingBox())!;
  const shot = await page.screenshot({ clip: box });
  return page.evaluate(async ({ png, box }) => {
    const image = new Image(); image.src = `data:image/png;base64,${png}`; await image.decode();
    const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
    const ctx = canvas.getContext('2d')!; ctx.drawImage(image, 0, 0);
    const scale = image.width / box.width;
    const [cols, rows] = (document.querySelector('#terminal-size')?.textContent ?? '').split('×').map(Number);
    const cellW = box.width / cols * scale, cellH = box.height / rows * scale;
    const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
    const light = (x: number, y: number) => { const i = (y * image.width + x) * 4; return 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]; };
    const from = Math.round(0.5 * cellH), to = Math.round(2.5 * cellH), left = Math.floor(3 * cellW), right = Math.ceil(4 * cellW);
    const xs: number[] = [], levels: number[] = [];
    for (let y = from; y <= to; y++) {
      // Skip the pixel rows of the horizontal ─ of ┼: lit across the whole cell.
      let across = 0; for (let x = left; x < right; x++) if (light(x, y) > 100) across++;
      if (across > 0.6 * (right - left)) continue;
      let best = left; for (let x = left; x < right; x++) if (light(x, y) > light(best, y)) best = x;
      xs.push(best); levels.push(light(best, y));
    }
    const peak = Math.max(...levels);
    const seams = levels.map((level, i) => level < 0.95 * peak ? from + i : -1).filter(y => y >= 0);
    return { rows: levels.length, xs: [...new Set(xs)], weakest: Math.round(100 * Math.min(...levels) / peak), seams };
  }, { png: shot.toString('base64'), box });
}

try {
  for (const engine of [chromium, webkit]) {
    await test(`${engine.name()}: WebGL renderer for the shown terminals`, async t => {
      const browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {});
      t.after(() => browser.close());
      async function open(options: { noWebgl?: boolean; closed?: number; scale?: number } = {}) {
        const page = await browser.newPage({ viewport: { width: 1220, height: 800 }, deviceScaleFactor: options.scale ?? 1 }); t.after(() => page.close());
        await countContexts(page, options.noWebgl);
        await installWorkbench(page, { open: 3, closed: options.closed ?? 1, projects: 1 }); await workbenchReady(page, url);
        return page;
      }

      await t.test('a shown terminal draws with WebGL and its table lines join between rows', async () => {
        // 2x like a Retina Mac, where the seams of the DOM renderer were seen.
        const page = await open({ scale: 2 });
        assert.equal(await renderer(page, '.pane:nth-child(1)'), 'webgl');
        assert.equal(await page.locator('.pane:nth-child(1) .xterm-rows').count(), 0, 'the DOM rows are gone');
        assert.deepEqual(await dataset(page), { live: 1, state: 'webgl' });
        assert.equal(await liveContexts(page), 1, 'the hidden tabs have no context');
        // Accessibility and input are xterm's own, not the renderer's.
        assert.equal(await page.locator('.pane:nth-child(1) .xterm-helper-textarea').count(), 1);
        await page.evaluate(table => (window as any).workbench.out('open-0', table), table); await page.waitForTimeout(400);
        const stroke = await verticalStroke(page);
        assert.ok(stroke.rows > 20, 'the ┼/│ column was found');
        assert.deepEqual(stroke.seams, [], `the vertical line of ├──┼──┤ and the │ below it touch, with no dimmer seam (weakest ${stroke.weakest} %)`);
        assert.equal(stroke.xs.length, 1, `┼ and │ share one stroke, no sideways jog (x: ${stroke.xs.join(', ')})`);
      });

      await t.test('without WebGL2 the terminal stays on DOM and works', async () => {
        const page = await open({ noWebgl: true });
        assert.equal(await renderer(page, '.pane:nth-child(1)'), 'dom');
        assert.deepEqual(await dataset(page), { live: 0, state: 'unavailable' });
        assert.equal(await page.locator('.pane:nth-child(1) .xterm-screen canvas').count(), 0, 'no canvas left behind');
        await page.evaluate(() => (window as any).workbench.out('open-0', 'SIN-WEBGL\r\n'));
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent?.includes('SIN-WEBGL'));
        await page.locator('#toggle-split').click(); await page.waitForTimeout(300);
        assert.equal(await renderer(page, '.pane:nth-child(2)'), 'dom', 'one attempt per window, not per terminal');
      });

      await t.test('a lost context goes back to DOM, keeps the output, and WebGL comes back when shown again', async () => {
        const page = await open();
        await page.evaluate(() => (window as any).workbench.out('open-0', 'ANTES\r\n'));
        assert.equal(await renderer(page, '.pane:nth-child(1)'), 'webgl');
        await page.evaluate(() => {
          const canvas = Array.from(document.querySelectorAll<HTMLCanvasElement>('.pane:nth-child(1) .xterm-screen canvas')).find(c => !!c.getContext('webgl2'))!;
          canvas.getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext();
        });
        // The addon waits 3 s for a restore before it reports the loss.
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent?.includes('ANTES'), undefined, { timeout: 8000 });
        assert.equal(await renderer(page, '.pane:nth-child(1)'), 'dom');
        assert.deepEqual(await dataset(page), { live: 0, state: 'webgl' });
        await page.evaluate(() => (window as any).workbench.out('open-0', 'DESPUES\r\n'));
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent?.includes('DESPUES'));
        // Another session in the pane, then back: a new context.
        await page.locator('#session-tabs .session-tab[data-session-id="open-1"]').click(); await page.waitForTimeout(200);
        await page.locator('#session-tabs .session-tab[data-session-id="open-0"]').click(); await page.waitForTimeout(200);
        assert.equal(await renderer(page, '.pane:nth-child(1)'), 'webgl');
        assert.equal(await liveContexts(page), 1);
      });

      await t.test('opening and closing 50 views keeps the live contexts bounded to the shown terminals', async () => {
        const page = await open({ closed: 10 });
        let most = 0;
        await page.locator('button[data-filter="closed"]').click();
        for (let i = 0; i < 50; i++) {
          await page.locator(`#session-list .session-item[data-session-id="closed-${i % 10}"]`).click();
          await page.locator('#history-view').waitFor();
          assert.equal(await renderer(page, '#history-terminal'), 'webgl', `history ${i}`);
          most = Math.max(most, await liveContexts(page));
          await page.locator('#history-back').click(); await page.waitForTimeout(30);
          if (i % 10 === 9) { await page.locator('#toggle-split').click(); await page.waitForTimeout(100); most = Math.max(most, await liveContexts(page)); }
        }
        assert.ok(most <= 2, `at most the shown terminals (2 panes) hold a context: saw ${most}`);
        const created = await page.evaluate(() => (window as any).webglContexts.length);
        assert.ok(created >= 50, `every view got its own context (${created})`);
        const { live } = await dataset(page);
        assert.equal(await liveContexts(page), live, 'every other context was released at once, not left to the collector');
        assert.ok(live <= 2);
      });

      await t.test('Configuración: «Compatible (DOM)» releases every context at once and is remembered', async () => {
        const page = await open();
        await page.locator('#toggle-split').click(); await page.waitForTimeout(400);
        assert.equal(await liveContexts(page), 2);
        await page.locator('#open-settings').click();
        await page.waitForFunction(() => document.querySelector('dialog.settings-dialog')?.getAttribute('aria-busy') === 'false');
        const select = page.getByLabel('Dibujo del terminal');
        assert.equal(await select.inputValue(), 'webgl', 'WebGL by default');
        const resizes = await resizeCount(page);
        await select.selectOption('dom'); await page.waitForTimeout(400);
        assert.equal(await liveContexts(page), 0);
        assert.equal(await renderer(page, '.pane:nth-child(1)'), 'dom'); assert.equal(await renderer(page, '.pane:nth-child(2)'), 'dom');
        assert.equal(await page.evaluate(() => localStorage.getItem('aw-terminal-renderer')), 'dom');
        assert.ok(await resizeCount(page) - resizes <= 2, 'at most one resize per visible terminal');
        await select.selectOption('webgl'); await page.waitForTimeout(400);
        assert.equal(await liveContexts(page), 2);
        assert.equal(await page.evaluate(() => localStorage.getItem('aw-terminal-renderer')), null);
        await page.keyboard.press('Escape');
      });
    });
  }
} finally {
  await server.close();
}
