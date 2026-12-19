/** WebGL renderer for the terminals on screen (1.4.4). A shown terminal draws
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
import { BUDGET, p95 } from '../../../../../scripts/performance-budget.mjs';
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
type Stroke = { rows: number; xs: number[]; weakest: number; seams: number[]; contrast: number; horizontalRows: number; center: number };
function assertContinuousStroke(stroke: Stroke) {
  assert.ok(stroke.contrast > 80, `the stroke must contrast with the background (${stroke.contrast})`);
  assert.ok(stroke.horizontalRows >= 2, 'both horizontal table segments must be visible');
  assert.ok(stroke.rows > 20, 'the vertical column was found');
  assert.deepEqual(stroke.seams, [], `the vertical line has no dim seam (weakest ${stroke.weakest} %)`);
  assert.equal(stroke.xs.length, 1, 'the vertical line stays at one x');
  assert.ok(Math.abs(stroke.xs[0] - stroke.center) < 4, 'the line is centered in the expected cell');
}
async function verticalStroke(page: Page, damage = false): Promise<Stroke> {
  const box = (await page.locator('.pane:nth-child(1) .xterm-screen').boundingBox())!;
  const shot = await page.screenshot({ clip: box });
  return page.evaluate(async ({ png, box, damage }) => {
    const image = new Image(); image.src = `data:image/png;base64,${png}`; await image.decode();
    const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
    const ctx = canvas.getContext('2d')!; ctx.drawImage(image, 0, 0);
    const scale = image.width / box.width;
    const [cols, rows] = (document.querySelector('#terminal-size')?.textContent ?? '').split('×').map(Number);
    const cellW = box.width / cols * scale, cellH = box.height / rows * scale;
    const sample = ctx.getImageData(Math.floor(4.5 * cellW), Math.floor(4.5 * cellH), 1, 1).data;
    const background = 0.299 * sample[0] + 0.587 * sample[1] + 0.114 * sample[2];
    if (damage) { ctx.fillStyle = `rgb(${sample[0]},${sample[1]},${sample[2]})`; ctx.fillRect(Math.floor(3 * cellW), Math.floor(1.5 * cellH), Math.ceil(cellW), 2); }
    const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
    const light = (x: number, y: number) => { const i = (y * image.width + x) * 4; return 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]; };
    const from = Math.round(0.5 * cellH), to = Math.round(2.5 * cellH), left = Math.floor(3 * cellW), right = Math.ceil(4 * cellW);
    const xs: number[] = [], levels: number[] = [];
    let horizontalRows = 0;
    for (let y = from; y <= to; y++) {
      // Skip the pixel rows of the horizontal ─ of ┼: lit across the whole cell.
      let across = 0; for (let x = left; x < right; x++) if (light(x, y) > background + 80) across++;
      if (across > 0.6 * (right - left)) { horizontalRows++; continue; }
      let best = left; for (let x = left; x < right; x++) if (light(x, y) > light(best, y)) best = x;
      xs.push(best); levels.push(light(best, y));
    }
    const peak = Math.max(...levels);
    const seams = levels.map((level, i) => level < 0.95 * peak ? from + i : -1).filter(y => y >= 0);
    return { rows: levels.length, xs: [...new Set(xs)], weakest: Math.round(100 * Math.min(...levels) / peak), seams, contrast: peak - background, horizontalRows, center: (left + right) / 2 };
  }, { png: shot.toString('base64'), box, damage });
}

/** The fixture queues an event; the poller, xterm write and compositor finish later. */
async function waitForStroke(page: Page, visible: boolean): Promise<Stroke> {
  const deadline = Date.now() + 8000;
  let stroke: Stroke;
  do {
    stroke = await verticalStroke(page);
    if (visible ? stroke.contrast > 80 && stroke.horizontalRows >= 2 : stroke.contrast <= 80) return stroke;
    await page.waitForTimeout(50);
  } while (Date.now() < deadline);
  return stroke;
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
        // Pixels are checked in WebKit, the engine of the real app (WKWebView). Chrome's
        // page screenshot returns the WebGL canvas blank here, headless or not, so the
        // stroke would never be seen; the renderer and context checks above still hold.
        if (engine !== chromium) {
          await page.evaluate(table => (window as any).workbench.out('open-0', table), table);
          const stroke = await waitForStroke(page, true);
          assertContinuousStroke(stroke);
          const broken = await verticalStroke(page, true);
          assert.throws(() => assertContinuousStroke(broken), /dim seam/);
          await page.evaluate(() => (window as any).workbench.out('open-0', '\x1b[2J\x1b[H'));
          const blank = await waitForStroke(page, false);
          assert.throws(() => assertContinuousStroke(blank), /contrast/);
        }
      });

      await t.test('both visible panes keep WebGL when focus changes', async () => {
        const page = await open();
        await page.locator('#toggle-split').click();
        await page.waitForFunction(() => (document.querySelector('#workbench') as HTMLElement).dataset.webglTerminals === '2');
        const created = await page.evaluate(() => (window as any).webglContexts.length);
        await page.locator('.pane:nth-child(2) .xterm-helper-textarea').focus();
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(2)')?.classList.contains('is-focused'));
        assert.equal(await renderer(page, '.pane:nth-child(1)'), 'webgl');
        assert.equal(await renderer(page, '.pane:nth-child(2)'), 'webgl');
        assert.equal(await liveContexts(page), 2);
        assert.equal(await page.evaluate(() => (window as any).webglContexts.length), created, 'focus does not replace a live context');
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
        await page.locator('#open-settings').click();
        await page.waitForFunction(() => document.querySelector('dialog.settings-dialog')?.getAttribute('aria-busy') === 'false');
        const select = page.getByLabel('Dibujo del terminal');
        await select.selectOption('dom'); await select.selectOption('webgl');
        assert.match(await page.locator('.settings-dialog-status').innerText(), /compatible \(DOM\)/, 'announced mode is the effective renderer');
      });

      await t.test('a denied localStorage getter does not stop startup or preference changes', async () => {
        const page = await browser.newPage(); t.after(() => page.close());
        await page.addInitScript(() => Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('denied', 'SecurityError'); } }));
        await countContexts(page);
        await installWorkbench(page, { open: 1, closed: 0, projects: 1 }); await workbenchReady(page, url);
        assert.equal(await renderer(page, '.pane:nth-child(1)'), 'webgl');
        await page.locator('#open-settings').click();
        await page.waitForFunction(() => document.querySelector('dialog.settings-dialog')?.getAttribute('aria-busy') === 'false');
        await page.getByLabel('Dibujo del terminal').selectOption('dom');
        assert.equal(await renderer(page, '.pane:nth-child(1)'), 'dom');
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

      await t.test('8 vivas y 12 totales con parentesco · latencia, foco y contextos', async () => {
        const page = await browser.newPage({ viewport: { width: 1220, height: 800 } });
        t.after(() => page.close());
        await countContexts(page);
        await installWorkbench(page, { open:8, closed:4, limit:8, projects:1, kinds:['codex'],
          orchestration:{ version:1, launchVersion:1, messagingVersion:1, uiVersion:1,
            roots:[{id:'open-0',enabled:true,rootCwd:'/synthetic',maxChildren:2}],
            children:['open-1','open-2','closed-2'].map(id => ({id, parentId:'open-0',rootId:'open-0',provider:'codex',canonicalCwd:'/synthetic/'+id})) } });
        await workbenchReady(page,url);
        const summary = page.locator('#orchestration-tree summary');
        await summary.press('Enter');
        assert.match(await summary.innerText(), /2\/2/);
        const switches:number[] = [], attention:number[] = [];
        for (let i=0;i<20;i++) {
          // Measure from selection through the next paint, excluding Playwright transport.
          switches.push(await page.evaluate(async i => {
            const id = 'open-' + (3 + i % 5);
            const tab = document.querySelector<HTMLButtonElement>('#session-tabs [data-session-id="'+id+'"] .session-tab-select')!;
            const start = performance.now();
            tab.click();
            await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            if (tab.getAttribute('aria-current') !== 'true') throw new Error('No cambió la sesión');
            return performance.now() - start;
          }, i));
          assert.ok(await liveContexts(page) <= BUDGET.webglMax);
          // Sample different points in the existing status cycle, without forcing a refresh.
          await page.waitForTimeout((i * 1050) % 3000);
          const started = await page.evaluate(i => {
            const w = window as any;
            w.beforeTree = document.querySelector('.pane .xterm');
            w.beforeFocus = document.activeElement;
            const tree = w.orchestrationFixture.tree;
            tree.children[0].queue = i % 2 ? 'permission_pending' : 'uncertain';
            tree.revision++;
            return performance.now();
          },i);
          await page.waitForFunction(label => document.querySelector('#session-alerts')?.getAttribute('title')?.includes(label),
            i % 2 ? 'Permiso pendiente' : 'Entrega incierta', {timeout:5000});
          attention.push(await page.evaluate(start => {
            const w = window as any;
            if (!w.beforeTree || w.beforeTree !== document.querySelector('.pane .xterm') || w.beforeFocus !== document.activeElement)
              throw new Error('Se reconstruyó el terminal o se movió el foco');
            return performance.now() - start;
          },started));
          assert.ok(await liveContexts(page) <= BUDGET.webglMax);
        }
        assert.ok(p95(switches) < BUDGET.sessionP95Ms);
        assert.ok(p95(attention) <= BUDGET.attentionP95Ms);
        const calls:string[] = await page.evaluate(() => (window as any).orchestrationFixture.calls);
        assert.equal(calls.filter(op => op === 'orchestration_tree').length,21);
        assert.ok(!calls.includes('orchestration_detail'));
      });

      await t.test('12 sessions, 8 live: switching recovers hidden output and bounds WebGL after a loss', async () => {
        const page = await browser.newPage({ viewport: { width: 1220, height: 800 } }); t.after(() => page.close());
        await countContexts(page);
        await installWorkbench(page, { open: 8, closed: 4, projects: 1, limit: 8 });
        await workbenchReady(page, url);
        assert.equal(await page.evaluate(() => (window as any).workbench.sessions.length), 12);
        await page.evaluate(() => (window as any).workbench.out('open-7', 'SALIDA-OCULTA\r\n'));
        await page.locator('#session-tabs .session-tab[data-session-id="open-7"]').click();
        await page.waitForFunction(() => (document.querySelector('#workbench') as HTMLElement).dataset.webglTerminals === '1');
        assert.equal(await liveContexts(page), 1);
        await page.evaluate(() => {
          const canvas = Array.from(document.querySelectorAll<HTMLCanvasElement>('.pane:nth-child(1) .xterm-screen canvas')).find(c => !!c.getContext('webgl2'))!;
          canvas.getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext();
        });
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent?.includes('SALIDA-OCULTA'), undefined, { timeout: 8000 });
        assert.equal(await liveContexts(page), 0);
        await page.evaluate(() => (window as any).workbench.out('open-7', 'SALIDA-POSTERIOR\r\n'));
        await page.waitForFunction(() => document.querySelector('.pane:nth-child(1) .xterm-rows')?.textContent?.includes('SALIDA-POSTERIOR'));
        await page.locator('#session-tabs .session-tab[data-session-id="open-0"]').click();
        await page.locator('#session-tabs .session-tab[data-session-id="open-7"]').click();
        await page.waitForFunction(() => (document.querySelector('#workbench') as HTMLElement).dataset.webglTerminals === '1');
        assert.ok(await liveContexts(page) <= 2);
      });

      await t.test('focused context loss does not retain the WebGL cursor blink interval', async () => {
        const page = await browser.newPage(); t.after(() => page.close());
        await page.addInitScript(() => {
          const active = new Set<number>(); const set = window.setInterval.bind(window), clear = window.clearInterval.bind(window);
          window.setInterval = ((handler: TimerHandler, delay?: number, ...args: any[]) => {
            const id = set(handler, delay, ...args); if (delay === 600) active.add(id); return id;
          }) as typeof window.setInterval;
          window.clearInterval = ((id?: number) => { if (id !== undefined) active.delete(id); clear(id); }) as typeof window.clearInterval;
          (window as any).blinkIntervals = active;
        });
        await countContexts(page);
        await installWorkbench(page, { open: 1, closed: 0, projects: 1 }); await workbenchReady(page, url);
        await page.locator('.pane:nth-child(1) .xterm-helper-textarea').focus();
        await page.waitForFunction(() => (window as any).blinkIntervals.size > 0);
        await page.evaluate(() => {
          const canvas = Array.from(document.querySelectorAll<HTMLCanvasElement>('.pane:nth-child(1) .xterm-screen canvas')).find(c => !!c.getContext('webgl2'))!;
          canvas.getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext();
        });
        await page.waitForFunction(() => (document.querySelector('#workbench') as HTMLElement).dataset.webglTerminals === '0', undefined, { timeout: 8000 });
        await page.waitForTimeout(800);
        assert.ok(await page.evaluate(() => (window as any).blinkIntervals.size) <= 1, 'the retired WebGL renderer no longer blinks');
      });

      await t.test('opening and closing 50 views keeps the live contexts bounded to the shown terminals', async () => {
        const page = await open({ closed: 50 });
        let most = 0;
        await page.locator('button[data-filter="closed"]').click();
        for (let i = 0; i < 50; i++) {
          await page.locator(`#session-list .session-item[data-session-id="closed-${i}"]`).click();
          await page.locator('#history-view').waitFor();
          assert.equal(await renderer(page, '#history-terminal'), 'webgl', `history ${i}`);
          assert.equal(await liveContexts(page), 1, `only Historial holds a context at view ${i}`);
          most = Math.max(most, await liveContexts(page));
          await page.locator('#history-back').click(); await page.waitForTimeout(30);
          if (i % 10 === 9) { await page.locator('#toggle-split').click(); await page.waitForTimeout(100); }
          const expected = Math.floor((i + 1) / 10) % 2 ? 2 : 1;
          assert.equal(await liveContexts(page), expected, `panes after returning from history ${i}`);
          most = Math.max(most, await liveContexts(page));
          if (i === 24) { await page.locator('#connect').click(); await page.waitForFunction(() => (document.querySelector('#workbench') as HTMLElement).dataset.webglTerminals === '1'); assert.equal(await liveContexts(page), 1, 'reconnect releases old contexts'); }
        }
        assert.ok(most <= 2, `at most the shown terminals (2 panes) hold a context: saw ${most}`);
        const created = await page.evaluate(() => (window as any).webglContexts.length);
        assert.ok(created >= 50, `every view got its own context (${created})`);
        const { live } = await dataset(page);
        assert.equal(await liveContexts(page), live, 'every other context was released at once, not left to the collector');
        assert.equal(live, 2);
        await page.locator('#open-pulso').click(); await page.waitForTimeout(100);
        assert.equal(await liveContexts(page), 0, 'Pulso holds no terminal context');
        await page.locator('#pulso-back-terminal').click(); await page.waitForTimeout(100);
        assert.equal(await liveContexts(page), 2, 'both pane contexts return after Pulso');
        await page.evaluate(() => (window as any).workbench.remove('closed-49'));
        await page.locator('#connect').click();
        await page.waitForFunction(() => !document.querySelector('#session-list .session-item[data-session-id="closed-49"]'));
        assert.equal(await liveContexts(page), 2, 'closing a session and reconnecting leaves only shown panes');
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

      await t.test('switching to DOM refits fractional-width cells without a container resize', async () => {
        const page = await open({ scale: 1 });
        const columns = () => page.locator('#terminal-size').innerText().then(text => Number(text.split('×')[0]));
        const accelerated = await columns();
        await page.locator('#open-settings').click();
        await page.waitForFunction(() => document.querySelector('dialog.settings-dialog')?.getAttribute('aria-busy') === 'false');
        const select = page.getByLabel('Dibujo del terminal');
        const before = await resizeCount(page);
        await select.selectOption('dom');
        await page.waitForFunction(before => (window as any).workbench.resizes.length > before, before);
        const compatible = await columns();
        assert.ok(compatible < accelerated, `DOM should fit fewer fractional-width cells (${accelerated} → ${compatible})`);
        await select.selectOption('webgl');
        await page.waitForFunction(cols => Number((document.querySelector('#terminal-size')?.textContent ?? '').split('×')[0]) > cols, compatible);
        await page.keyboard.press('Escape');
        await page.evaluate(() => {
          const canvas = Array.from(document.querySelectorAll<HTMLCanvasElement>('.pane:nth-child(1) .xterm-screen canvas')).find(c => !!c.getContext('webgl2'))!;
          canvas.getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext();
        });
        await page.waitForFunction(cols => Number((document.querySelector('#terminal-size')?.textContent ?? '').split('×')[0]) === cols, compatible, { timeout: 8000 });
        assert.equal(await renderer(page, '.pane:nth-child(1)'), 'dom');
      });
    });
  }
} finally {
  await server.close();
}
