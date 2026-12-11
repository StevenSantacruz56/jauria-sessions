/**
 * «Liberar espacio…» (1.4.1): the ended sessions ordered by what deleting their
 * saved output frees, one «Borrar salida…» per row. Each deletion goes through
 * the existing `purge_history` flow and its native confirmation; this dialog
 * deletes nothing in bulk, and live or unconfirmed sessions never appear. The
 * runner's own automatic retention (1.4.1, a Configuración switch) is separate.
 *
 * A runner that announces `historyUsageVersion` reports per-session usage in one
 * read (`history_usage`). An older one does not, so the dialog counts it from the
 * stored events (`events`, read-only, 256 per page) while it is open; that count is
 * kept for the window and continued from where it stopped the next time.
 */
import { historyFillLine, historyMeaning, orderFreeSpace, tallyEvents, usageLabel, type FreeSpaceCandidate, type HistoryRetention, type SessionUsage } from './history-space';
import { providerLabel } from './workspace';

type Event = { seq: number; sessionId: string; kind: string; data: string };
type Options = {
  request: <T>(op: string, args: object) => Promise<T>;
  isConnected: () => boolean;
  busy: () => boolean;
  /** Runner generation: a new one restarts the count. */
  generation: () => string | null;
  lastSeq: () => number;
  /** The runner answers `history_usage` (historyUsageVersion 1). */
  usageByRunner?: () => boolean;
  retention: () => HistoryRetention | undefined;
  /** Ended sessions only (never live or unconfirmed), most recent first. */
  sessions: () => { id: string; title: string; kind: string; status: string }[];
  statusLabel: (status: string) => string;
  /** Existing purge flow with its native confirmation; true when the runner confirmed it. */
  purge: (id: string) => Promise<boolean>;
  fallbackFocus?: () => (HTMLElement | null)[];
};

const PAGE = 256;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); if (className) node.className = className; if (text) node.textContent = text; return node;
}

export function mountFreeSpace(options: Options) {
  let disposed = false, scanning = false, opener: HTMLElement | null = null;
  let countedGeneration: string | null = null, countedThrough = 0, scanTarget = 0, scanError = '';
  const usage = new Map<string, SessionUsage>();
  let listKey = '';

  const dialog = element('dialog', 'session-dialog free-space-dialog'); dialog.id = 'free-space-dialog';
  const title = element('h2', '', 'Liberar espacio del historial'); title.id = 'free-space-title'; title.tabIndex = -1;
  dialog.setAttribute('aria-labelledby', title.id);
  const heading = element('header', 'dialog-heading'); const copy = element('div');
  const fill = element('p', 'free-space-fill'); fill.id = 'free-space-fill';
  copy.append(title, fill); heading.append(copy);
  const help = element('p', 'free-space-help', `${historyMeaning} Borrar la salida de una sesión terminada conserva su estado, su carpeta y sus archivos; aquí macOS pide confirmación para cada una. Si en Configuración está activado «Borrar automáticamente la salida guardada de sesiones terminadas», Jauría también la borra sin preguntar, empezando por las más antiguas, cuando el historial llega al 80 %. Las sesiones abiertas y las que están sin confirmar no aparecen ni se borran.`);
  const status = element('p', 'free-space-status'); status.id = 'free-space-status'; status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  const list = element('ul', 'free-space-list'); list.id = 'free-space-list'; list.setAttribute('aria-labelledby', title.id);
  const footer = element('footer', 'dialog-footer');
  const closeButton = element('button', 'secondary', 'Cerrar'); closeButton.type = 'button';
  footer.append(closeButton);
  dialog.append(heading, help, status, list, footer);
  document.body.append(dialog);

  const isOpen = () => !disposed && dialog.open;

  function candidates(): FreeSpaceCandidate[] {
    const complete = !scanning && countedThrough >= scanTarget && countedGeneration === options.generation();
    return options.sessions().map(s => ({ ...s, usage: usage.get(s.id) ?? (complete ? { rows: 0, bytes: 0 } : null) }));
  }

  function render() {
    if (!isOpen()) return;
    const retention = options.retention();
    fill.textContent = historyFillLine(retention);
    const connected = options.isConnected();
    const percent = scanTarget > 0 ? Math.min(99, Math.floor(countedThrough / scanTarget * 100)) : 0;
    const message = !connected ? 'Sin conexión con el runner.' : scanError ? scanError : scanning ? `Calculando lo que guarda cada sesión… ${percent} %` : '';
    if (status.textContent !== message) status.textContent = message;
    const ordered = orderFreeSpace(candidates(), retention);
    const key = JSON.stringify([connected, options.busy(), ordered.map(c => [c.id, c.title, c.kind, c.status, c.usage?.rows ?? null, c.usage?.bytes ?? null])]);
    if (key === listKey) return;
    listKey = key;
    const focusedId = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).closest<HTMLElement>('[data-session-id]')?.dataset.sessionId : undefined;
    if (!ordered.length) {
      list.replaceChildren(element('li', 'free-space-empty', 'No hay sesiones terminadas. Si el historial sigue lleno, lo ocupan sesiones abiertas: cuando terminen podrás borrar su salida aquí.'));
      return;
    }
    list.replaceChildren(...ordered.map(candidate => {
      const row = element('li', 'free-space-row'); row.dataset.sessionId = candidate.id;
      const text = element('div', 'free-space-copy');
      text.append(element('strong', 'free-space-name', candidate.title), element('span', 'free-space-meta', `${providerLabel(candidate.kind)} · ${options.statusLabel(candidate.status)}`));
      const amount = element('span', 'free-space-amount', usageLabel(candidate.usage));
      const button = element('button', 'secondary', 'Borrar salida…'); button.type = 'button'; button.dataset.sessionId = candidate.id;
      button.setAttribute('aria-label', `Borrar la salida guardada de ${candidate.title}`);
      button.disabled = !connected || options.busy() || candidate.usage?.rows === 0;
      button.addEventListener('click', () => void purge(candidate.id));
      row.append(text, amount, button);
      return row;
    }));
    if (focusedId) list.querySelector<HTMLButtonElement>(`button[data-session-id="${CSS.escape(focusedId)}"]`)?.focus({ preventScroll: true });
  }

  async function scan() {
    if (scanning || disposed) return;
    const generation = options.generation();
    if (generation !== countedGeneration) { usage.clear(); countedThrough = 0; countedGeneration = generation; }
    scanTarget = Math.max(scanTarget, options.lastSeq());
    if (countedThrough >= scanTarget || !options.isConnected()) { render(); return; }
    scanning = true; scanError = ''; render();
    try {
      if (options.usageByRunner?.()) {
        const target = scanTarget;
        const report = await options.request<{ sessions: { id: string; rows: number; bytes: number }[] }>('history_usage', {});
        if (options.generation() === generation) {
          usage.clear();
          for (const s of report.sessions) if (typeof s.id === 'string' && Number.isFinite(s.rows) && Number.isFinite(s.bytes)) usage.set(s.id, { rows: s.rows, bytes: s.bytes });
          countedThrough = target;
        }
        return;
      }
      while (isOpen() && options.isConnected() && options.generation() === generation && countedThrough < scanTarget) {
        const page = await options.request<{ events: Event[]; hasMore: boolean }>('events', { after: countedThrough, limit: PAGE });
        if (options.generation() !== generation) break;
        const events = page.events.filter(event => event.seq > countedThrough && event.seq <= scanTarget);
        tallyEvents(events, usage);
        if (!page.events.length) { countedThrough = scanTarget; break; }
        countedThrough = Math.max(countedThrough, page.events.at(-1)!.seq);
        render();
      }
    } catch {
      scanError = 'No se pudo calcular lo que guarda cada sesión; la lista sigue el orden de las sesiones. Cierra y vuelve a abrir para reintentar.';
    } finally {
      scanning = false; render();
    }
  }

  async function purge(id: string) {
    if (!options.isConnected() || options.busy()) return;
    const confirmed = await options.purge(id);
    if (disposed) return;
    if (confirmed) usage.set(id, { rows: 0, bytes: 0 });
    render();
  }

  function restoreFocus() {
    const canFocus = (node: HTMLElement | null): node is HTMLElement => !!node && node.isConnected && node.getClientRects().length > 0 && !(node as HTMLButtonElement).disabled;
    const target = [opener, ...(options.fallbackFocus?.() ?? [])].find(canFocus) ?? null;
    opener = null; target?.focus();
  }
  closeButton.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { if (!disposed) restoreFocus(); });

  return {
    get isOpen() { return isOpen(); },
    open(from?: HTMLElement | null) {
      if (disposed || dialog.open) return;
      opener = from ?? (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null);
      listKey = ''; dialog.showModal(); title.focus();
      render(); void scan();
    },
    /** Status changed (retention, sessions, connection): repaint and count new events. */
    refresh() { if (!isOpen()) return; render(); if (!scanning) void scan(); },
    /** The runner deleted saved output on its own: count again (purges may not move lastSeq). */
    invalidate() { countedGeneration = null; scanTarget = 0; listKey = ''; if (isOpen() && !scanning) void scan(); },
    close() { if (isOpen()) dialog.close(); },
    dispose() { if (disposed) return; disposed = true; if (dialog.open) dialog.close(); dialog.remove(); },
  };
}
