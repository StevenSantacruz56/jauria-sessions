import type { ITerminalAddon, IDisposable, Terminal } from '@xterm/xterm';

/**
 * 1.4.3: the WebGL renderer of xterm (@xterm/addon-webgl) for the terminals on
 * screen. It draws box-drawing characters (U+2500–U+257F) with its own glyphs,
 * so the tables of Claude Code join between rows; the DOM renderer leaves gaps.
 *
 * WebKit keeps about 16 live WebGL contexts per page and drops the oldest past
 * that, so a context exists only for a terminal that is shown (the panes and
 * the Historial view), up to `cap`; a hidden, closed or disposed view releases
 * its context at once (WEBGL_lose_context, not left to the collector). Anything
 * that fails falls back to the DOM renderer, which xterm restores when the addon
 * is disposed: WebGL2 missing or the addon throwing turns WebGL off for this
 * window; a lost context returns that terminal to DOM and it retries the next
 * time it is shown, until `maxLosses` losses turn WebGL off for this window.
 * `aw-terminal-renderer` = `dom` in local storage (Configuración) keeps DOM.
 */
export type TerminalRenderer = 'webgl' | 'dom';
export const terminalRendererKey = 'aw-terminal-renderer';

export function rendererStorage(get: () => Storage = () => window.localStorage): Storage | undefined {
  try { return get(); } catch { return undefined; }
}
export function readTerminalRenderer(storage?: Pick<Storage, 'getItem'>): TerminalRenderer {
  try { return storage?.getItem(terminalRendererKey) === 'dom' ? 'dom' : 'webgl'; } catch { return 'webgl'; }
}
export function saveTerminalRenderer(storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined, value: TerminalRenderer): void {
  try { if (value === 'dom') storage?.setItem(terminalRendererKey, 'dom'); else storage?.removeItem(terminalRendererKey); } catch { /* Optional view preference. */ }
}

/** Probe before addon activation: 0.18.0 leaves listeners behind if its constructor finds no WebGL2. */
export function webgl2Available(document: Pick<Document, 'createElement'>): boolean {
  const canvas = document.createElement('canvas');
  try {
    const gl = canvas.getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch { return false; }
}

export type WebglAddonLike = ITerminalAddon & { onContextLoss: (listener: () => void) => IDisposable };
/** Why a shown terminal is on DOM: the preference, no WebGL in this window, too many losses, or the cap. */
export type RendererState = 'webgl' | 'off' | 'unavailable' | 'lost';
export function rendererStatusText(value: TerminalRenderer, state: RendererState): string {
  const mode = value === 'dom' || state !== 'webgl' ? 'compatible (DOM)' : 'acelerado (WebGL)';
  return `Dibujo del terminal: ${mode}.`;
}
export type RendererOptions = {
  create: () => WebglAddonLike;
  available?: () => boolean;
  enabled: boolean;
  cap?: number;
  maxLosses?: number;
  /** After every change of the live count (tests read it from the DOM). */
  changed?: (live: number, state: RendererState) => void;
  rendererChanged?: (id: string, term: Terminal) => void;
  warn?: (message: string, error?: unknown) => void;
};
type Attached = { term: Terminal; addon: WebglAddonLike; canvases: HTMLCanvasElement[]; loss: IDisposable };

export class TerminalRenderers {
  private readonly attached = new Map<string, Attached>();
  /** Ids that lost their context while shown: no new context until they are hidden and shown again. */
  private readonly lostWhileShown = new Set<string>();
  private shown = new Set<string>();
  private enabled: boolean;
  private unavailable = false;
  private losses = 0;
  private readonly options: RendererOptions;
  constructor(options: RendererOptions) { this.options = options; this.enabled = options.enabled; }

  get live(): number { return this.attached.size; }
  get state(): RendererState { return !this.enabled ? 'off' : this.unavailable ? 'unavailable' : this.losses >= this.maxLosses ? 'lost' : 'webgl'; }
  has(id: string): boolean { return this.attached.has(id); }
  private get cap(): number { return Math.max(0, this.options.cap ?? 4); }
  private get maxLosses(): number { return this.options.maxLosses ?? 3; }

  /**
   * The terminals on screen now, in priority order (the focused one first).
   * Releases every other context, then gives one to each shown terminal that is
   * open (has an element), up to the cap. Cheap when nothing changed.
   */
  sync(shown: [string, Terminal][]): void {
    const ids = new Set(shown.map(([id]) => id));
    for (const id of this.lostWhileShown) if (!ids.has(id)) this.lostWhileShown.delete(id);
    for (const id of [...this.attached.keys()]) if (!ids.has(id)) this.release(id);
    this.shown = ids;
    if (this.state !== 'webgl') { this.releaseAll(); this.notify(); return; }
    for (const [id, term] of shown) {
      const current = this.attached.get(id);
      if (current && current.term !== term) this.release(id);
      if (this.attached.has(id) || this.lostWhileShown.has(id) || !term.element) continue;
      if (this.attached.size >= this.cap) break;
      if (!this.attach(id, term)) break;
    }
    this.notify();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.releaseAll();
    this.notify();
  }

  private attach(id: string, term: Terminal): boolean {
    const element = term.element!;
    const before = new Set(Array.from(element.querySelectorAll('canvas')));
    let addon: WebglAddonLike | undefined;
    try {
      if (this.options.available && !this.options.available()) throw new Error('WebGL2 unavailable');
      addon = this.options.create();
      term.loadAddon(addon);
    } catch (error) {
      // No WebGL2 (or the addon refused this page): DOM for the rest of this window.
      this.unavailable = true;
      this.options.warn?.('WebGL no disponible; el terminal sigue con el renderizador DOM.', error);
      try { addon?.dispose(); } catch { /* never activated */ }
      // A renderer that threw halfway may leave its layer canvases behind: the DOM renderer has none.
      for (const canvas of Array.from(element.querySelectorAll('canvas')).filter(c => !before.has(c))) { this.loseCanvases([canvas]); canvas.remove(); }
      this.releaseAll();
      this.notify();
      return false;
    }
    const canvases = Array.from(element.querySelectorAll('canvas')).filter(c => !before.has(c));
    const loss = addon.onContextLoss(() => {
      // The browser took the context back (limit, GPU reset): DOM now, retry when shown again.
      this.losses++;
      if (this.shown.has(id)) this.lostWhileShown.add(id);
      this.options.warn?.('Se perdió el contexto WebGL del terminal; vuelve al renderizador DOM.');
      this.release(id);
      if (this.state !== 'webgl') this.releaseAll();
    });
    this.attached.set(id, { term, addon, canvases, loss });
    this.options.rendererChanged?.(id, term);
    this.notify();
    return true;
  }

  /** Disposes the addon (xterm puts the DOM renderer back) and frees its WebGL context now. */
  release(id: string): void {
    const entry = this.attached.get(id); if (!entry) return;
    this.attached.delete(id);
    try { entry.loss.dispose(); } catch { /* already gone */ }
    // addon-webgl 0.18.0 forgets to dispose its cursor blink manager. Turning
    // blinking off disposes the manager before the renderer is detached.
    const blink = entry.term.options.cursorBlink;
    try { if (blink) entry.term.options.cursorBlink = false; } catch { /* terminal is closing */ }
    try { entry.addon.dispose(); } catch (error) { this.options.warn?.('No se pudo retirar el renderizador WebGL.', error); }
    try { if (blink) entry.term.options.cursorBlink = blink; } catch { /* terminal is closing */ }
    this.loseCanvases(entry.canvases);
    this.options.rendererChanged?.(id, entry.term);
    this.notify();
  }

  releaseAll(): void { for (const id of [...this.attached.keys()]) this.release(id); }

  private loseCanvases(canvases: HTMLCanvasElement[]): void {
    for (const canvas of canvases) {
      try {
        // Only a canvas that already holds a WebGL2 context answers; 2D layers return null.
        const gl = canvas.getContext('webgl2') as WebGL2RenderingContext | null;
        if (gl && !gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext();
      } catch { /* the context is gone already */ }
    }
  }

  private notified = '';
  private notify(): void {
    const key = `${this.attached.size}|${this.state}`; if (key === this.notified) return;
    this.notified = key; this.options.changed?.(this.attached.size, this.state);
  }
}
