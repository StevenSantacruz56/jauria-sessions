import { agentRank, paintAgentIndicator } from './agent-list';
import { seenPending, type ActivityKind, type ActivityFact } from './session-activity';

/**
 * Avisos in the top bar: the bell opens this popover; the pane heading and the
 * status bar carry the same priority alert in fixed-height slots. The popover
 * floats over the workbench (absolute positioning), so opening it, marking alerts
 * seen or receiving a new one never changes the terminal's size.
 */
export type AlertRow = { id: string; title: string; label: string; reason: string; unseen: boolean; kind: ActivityKind; unseenKeys?: readonly string[] };
export type DecisionRow = AlertRow & { rowId: string; keys: readonly string[]; origin: string; markable?: boolean };
type AlertInput = { id: string; reason: string; unseen: boolean; unseenKeys?: readonly string[] };

/** Rows in the sidebar's priority order: action, notices, unseen finish, working, waiting, no report; unseen first. */
export function alertRows(alerts: readonly AlertInput[], titleOf: (id: string) => string | undefined, activityOf: (id: string) => { kind: ActivityKind; label: string } | undefined): AlertRow[] {
  return alerts.map((alert, index) => {
    const activity = activityOf(alert.id);
    return { index, row: { id: alert.id, title: titleOf(alert.id) ?? 'Sesión', label: activity?.label ?? 'Aviso', reason: alert.reason, unseen: alert.unseen, kind: activity?.kind ?? 'unreported', ...(alert.unseenKeys ? { unseenKeys: alert.unseenKeys } : {}) } };
  }).sort((a, b) => agentRank(a.row.kind) - agentRank(b.row.kind) || Number(b.row.unseen) - Number(a.row.unseen) || a.index - b.index).map(entry => entry.row);
}

/** Independent facts from PR 1, associated with the existing attention keys. */
export function decisionRows(alerts: readonly (AlertInput & { keys: string[]; unseenKeys?: string[] })[], titleOf: (id: string) => string | undefined,
  activityOf: (id: string) => { kind: ActivityKind; label: string; facts: ActivityFact[] } | undefined): DecisionRow[] {
  const rows: DecisionRow[] = [];
  for (const alert of alerts) {
    const facts = activityOf(alert.id)?.facts ?? [];
    const used = new Set<string>();
    for (const fact of facts) {
      const keys = alert.keys.filter(key => !used.has(key) && (fact.kind === 'finished' ? /(:agent:finished:|:program:done$)/.test(key)
        : fact.kind === 'closed' ? /(:agent:ended:|:signal:ended$|:state:(exited|failed|interrupted|stopped)$)/.test(key)
        : fact.reason === seenPending || fact.reason === 'Permiso pendiente' ? key.includes(':permissions:') || key.includes(':agent:permission:')
        : /(:agent:needs:|:program:needs$|:state:)/.test(key)));
      keys.forEach(key => used.add(key));
      const identity = fact.kind === 'needs' ? (fact.reason === seenPending || fact.reason === 'Permiso pendiente' ? 'permission' : 'needs') : fact.kind;
      rows.push({ id: alert.id, rowId: `${alert.id}:${identity}`, title: titleOf(alert.id) ?? 'Sesión', label: fact.label,
        reason: fact.reason, origin: fact.origin, kind: fact.kind, keys, unseen: keys.some(key => alert.unseenKeys?.includes(key)),
        unseenKeys: keys.filter(key => alert.unseenKeys?.includes(key)) });
    }
    const keys = alert.keys.filter(key => !used.has(key));
    if (keys.length || !facts.length) rows.push({ id: alert.id, rowId: `${alert.id}:notice`, title: titleOf(alert.id) ?? 'Sesión', label: 'Aviso',
      reason: alert.reason, origin: 'origen sin confirmar', kind: 'notice', keys, unseen: keys.some(key => alert.unseenKeys?.includes(key)),
      unseenKeys: keys.filter(key => alert.unseenKeys?.includes(key)) });
  }
  return rows.sort((a, b) => agentRank(a.kind) - agentRank(b.kind) || Number(b.unseen) - Number(a.unseen));
}
export function filterDecisionRows(rows: readonly DecisionRow[], filter: 'all' | 'needs' | 'finished' | 'closed'): DecisionRow[] {
  return filter === 'all' ? [...rows] : rows.filter(row => row.kind === filter);
}

/** Only ranks survive a refresh. A returning session keeps its rank until close. */
export function visitRows<T extends AlertRow>(rows: readonly T[], ranks: Map<string, number>): T[] {
  const key = (row: T) => 'rowId' in row ? String(row.rowId) : row.id;
  for (const row of rows) if (!ranks.has(key(row))) ranks.set(key(row), ranks.size);
  return [...rows].sort((a, b) => ranks.get(key(a))! - ranks.get(key(b))!);
}

/** Selecting a session can move its alert to the end of its rank or clear it.
 * Keep visited IDs for one pass, always taking priority from the latest bell. */
export function createNeedsCycle() {
  let ids: string[] = [];
  let last: string | null = null;
  let started = false;
  const visited = new Set<string>();
  return {
    update(rows: readonly AlertRow[]) {
      ids = rows.filter(row => row.kind === 'needs' || row.kind === 'notice').map(row => row.id);
      for (const id of visited) if (!ids.includes(id)) visited.delete(id);
    },
    next(current: string | null): string | null {
      if (current !== last) visited.clear();
      if (started && current && ids.includes(current)) visited.add(current);
      let target = ids.find(id => !visited.has(id));
      if (!target) {
        visited.clear();
        target = ids.find(id => id !== current) ?? ids[0];
      }
      if (target) visited.add(target);
      if (ids.length) started = true;
      last = target ?? null;
      return last;
    },
  };
}

/** Status-bar counters: halo shapes (needs + notices), unseen finishes (check) and explicit working reports. */
export function statusCounts(kinds: readonly ActivityKind[]) {
  return { needs: kinds.filter(kind => kind === 'needs' || kind === 'notice').length, finished: kinds.filter(kind => kind === 'finished').length, working: kinds.filter(kind => kind === 'working').length };
}
export const needsLabel = (count: number) => `${count} te ${count === 1 ? 'necesita' : 'necesitan'}`;
export const finishedLabel = (count: number) => `${count} ${count === 1 ? 'terminó' : 'terminaron'}`;
export const workingLabel = (count: number) => `${count} trabajando`;
/**
 * The quiet slot agrees with the bell: «Sin avisos» only when the bell is at zero.
 * Alerts that no counter shows (rare lifecycle causes) read «N avisos».
 */
export function quietLabel(alerts: number, counts: { needs: number; finished: number }, hidden = 0): string | null {
  if (alerts === 0) return 'Sin avisos';
  if (counts.needs + counts.finished === 0) return `${alerts} ${alerts === 1 ? 'aviso' : 'avisos'}`;
  // Runner hasMore: the bell and the Dock count sessions the counters cannot classify; say so here too.
  return hidden > 0 ? `${hidden} sin listar` : null;
}

/** Identity of an unseen alert: its keys (runner keys carry epoch and sequence), else session and reason. */
const rowKeys = (row: AlertRow) => row.unseenKeys?.length ? row.unseenKeys : [`${row.id}:${row.reason}`];
/** Text for the polite live region when unseen alerts appear; null when nothing new arrived. */
export function alertAnnouncement(previous: ReadonlySet<string>, rows: readonly AlertRow[]): string | null {
  const fresh = rows.filter(row => row.unseen && rowKeys(row).some(key => !previous.has(key)));
  if (!fresh.length) return null;
  const first = fresh[0];
  return fresh.length === 1 ? `Nuevo aviso: ${first.title} · ${first.label}.` : `${fresh.length} avisos nuevos. El primero: ${first.title} · ${first.label}.`;
}
export const unseenKeys = (rows: readonly AlertRow[]) => new Set(rows.filter(row => row.unseen).flatMap(rowKeys));

export type AlertsPopoverOptions = {
  button: HTMLButtonElement;
  panel: HTMLElement;
  list: HTMLElement;
  onOpenSession: (id: string) => void;
  onMarkRow?: (row: DecisionRow) => void;
  /** Opening or closing changed; the owner re-renders (and hides the panel). */
  onToggle?: () => void;
};

import { claimFloating, release } from './floating';

export class AlertsPopover {
  private open = false;
  private renderedKey = '';
  private readonly ranks = new Map<string, number>();
  private filter: 'all' | 'needs' | 'finished' | 'closed' = 'all';
  private rows: readonly DecisionRow[] = [];
  private markedFocus: { id: string; index: number } | null = null;
  /** Shared dismissal rule (floating.ts): only one floating control open at a time. */
  private readonly floating = { contains: (node: Node) => this.options.panel.contains(node) || this.options.button.contains(node), close: (restore: boolean) => this.close(restore) };
  private readonly outside = (event: PointerEvent) => {
    const target = event.target as Node;
    if (!this.options.panel.contains(target) && !this.options.button.contains(target)) this.close(false);
  };
  private readonly escape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !this.open) return;
    const active = document.activeElement;
    if (active && active !== document.body && !this.options.panel.contains(active) && active !== this.options.button) return;
    event.preventDefault(); event.stopPropagation(); this.close(true);
  };

  constructor(private readonly options: AlertsPopoverOptions) {
    options.button.setAttribute('aria-haspopup', 'dialog'); options.button.setAttribute('aria-expanded', 'false');
    options.button.setAttribute('aria-controls', options.panel.id);
    // A marked button may be removed before its keyup; document still receives Escape.
    options.list.addEventListener('click', event => {
      const mark = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-mark-row]');
      if (mark) { const row = this.rows.find(row => row.rowId === mark.dataset.markRow); if (row) {
        this.markedFocus = { id: row.rowId, index: this.rows.indexOf(row) };
        options.onMarkRow?.(row);
      } return; }
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-session-id]');
      if (button) { this.close(false); options.onOpenSession(button.dataset.sessionId!); }
    });
  }

  get isOpen() { return this.open; }
  setFilter(filter: 'all' | 'needs' | 'finished' | 'closed') { this.filter = filter; }
  toggle() { if (this.open) this.close(true); else this.show(); }
  show() {
    if (this.open) return;
    this.open = true; this.options.button.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', this.outside, true);
    document.addEventListener('keydown', this.escape, true);
    claimFloating(this.floating);
    this.options.onToggle?.();
  }
  /** The caller hides the panel on its next render; `focusButton` returns focus to the bell. */
  close(focusButton: boolean) {
    if (!this.open) return;
    this.ranks.clear();
    this.open = false; this.options.button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', this.outside, true);
    document.removeEventListener('keydown', this.escape, true);
    this.markedFocus = null;
    release(this.floating);
    if (focusButton && !this.options.button.hidden) this.options.button.focus({ preventScroll: true });
    this.options.onToggle?.();
  }

  /** During a visit, surviving rows keep their buttons mounted. `more`: runner alerts not listed (hasMore). */
  render(rows: readonly DecisionRow[], more = 0) {
    const earliest = new Map<string, number>();
    for (const row of rows) for (const key of row.unseenKeys ?? []) {
      const match = /:agent:[a-z]+:\d+:(\d+)$/.exec(key);
      if (match) earliest.set(row.id, Math.min(earliest.get(row.id) ?? Infinity, Number(match[1])));
    }
    rows = rows.map(row => {
      const seqs = row.keys.flatMap(key => { const match = /:agent:[a-z]+:\d+:(\d+)$/.exec(key); return match ? [Number(match[1])] : []; });
      return { ...row, markable: !seqs.length || Math.max(...seqs) <= (earliest.get(row.id) ?? Infinity) };
    });
    rows = filterDecisionRows(rows, this.filter);
    this.rows = rows;
    const continuing = this.ranks.size > 0;
    if (this.open) rows = visitRows(rows, this.ranks);
    const key = JSON.stringify([rows.map(row => row.rowId), more]);
    const list = this.options.list;
    if (key !== this.renderedKey) {
      this.renderedKey = key;
      const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement) ? { id: document.activeElement.closest<HTMLElement>('[data-alert-id]')?.dataset.alertId, mark: !!document.activeElement.dataset.markRow } : undefined;
      // Keep existing buttons under the pointer when new alerts arrive.
      const ids = new Set(rows.map(row => row.rowId));
      for (const child of Array.from(list.children)) {
        const id = child.getAttribute('data-alert-id');
        if (!continuing || !id || !ids.has(id)) child.remove();
      }
      for (const [index, row] of rows.entries()) {
        const next = list.children.item(index);
        if (next?.getAttribute('data-alert-id') === row.rowId) continue;
        const item = document.createElement('li'); item.className = 'alerts-row'; item.dataset.alertId = row.rowId;
        const indicator = document.createElement('span'); indicator.className = 'agent-indicator'; indicator.setAttribute('aria-hidden', 'true');
        const copy = document.createElement('span'); copy.className = 'alerts-row-copy';
        const title = document.createElement('span'); title.className = 'alerts-row-title';
        const reason = document.createElement('span'); reason.className = 'alerts-row-reason';
        copy.append(title, reason);
        const open = document.createElement('button'); open.type = 'button'; open.className = 'quiet alerts-row-open'; open.dataset.sessionId = row.id; open.textContent = 'Abrir';
        const mark = document.createElement('button'); mark.type = 'button'; mark.className = 'quiet alerts-row-mark'; mark.dataset.markRow = row.rowId; mark.textContent = 'Marcar visto';
        item.append(indicator, copy, open, mark); list.insertBefore(item, next);
      }
      if (more) {
        // Discreet and non-interactive: the list is not complete.
        const hint = document.createElement('li'); hint.className = 'alerts-more';
        hint.textContent = `y ${more} más sin listar`; hint.title = 'El runner tiene más sesiones con avisos de las que envió. Abrir y marcar vistas las de la lista deja sitio a las demás.';
        list.append(hint);
      }
      if (focused?.id && !this.markedFocus) (list.querySelector<HTMLElement>(`[data-alert-id="${CSS.escape(focused.id)}"] button[data-${focused.mark ? 'mark-row' : 'session-id'}]:not([hidden])`)
        ?? list.querySelector<HTMLElement>('.alerts-row button')
        ?? this.options.panel.querySelector<HTMLElement>('[data-decision-filter][aria-pressed="true"]'))?.focus({ preventScroll: true });
    }
    for (const row of rows) {
      const item = list.querySelector<HTMLElement>(`[data-alert-id="${CSS.escape(row.rowId)}"]`); if (!item) continue;
      item.dataset.unseen = String(row.unseen);
      paintAgentIndicator(item.querySelector<HTMLElement>('.agent-indicator')!, row.kind, row.label);
      const title = item.querySelector('.alerts-row-title')!; if (title.textContent !== row.title) title.textContent = row.title;
      const prefix = row.unseen ? 'Sin ver · ' : row.label === seenPending ? '' : 'Visto · ';
      const reason = `${prefix}${row.label}${row.reason && row.reason !== row.label ? ` · ${row.reason}` : ''} · ${row.origin}`;
      const reasonNode = item.querySelector('.alerts-row-reason')!; if (reasonNode.textContent !== reason) reasonNode.textContent = reason;
      const open = item.querySelector<HTMLButtonElement>('button')!; const label = `Abrir sesión ${row.title}`;
      if (open.getAttribute('aria-label') !== label) open.setAttribute('aria-label', label);
      const mark = item.querySelector<HTMLButtonElement>('[data-mark-row]')!;
      mark.hidden = !row.unseen || row.keys.length === 0 || row.markable === false;
      mark.setAttribute('aria-label', `Marcar visto ${row.label} de ${row.title}`);
      if (mark.hidden && document.activeElement === mark) open.focus({ preventScroll: true });
    }
    if (this.markedFocus && this.open) {
      const { id, index } = this.markedFocus;
      const target = list.querySelector<HTMLElement>(`[data-alert-id="${CSS.escape(id)}"] button[data-mark-row]:not([hidden])`)
        ?? list.querySelector<HTMLElement>(`[data-alert-id="${CSS.escape(id)}"] button[data-session-id]`)
        ?? list.querySelector<HTMLElement>(`.alerts-row:nth-child(${Math.min(index + 1, rows.length)}) button`)
        ?? this.options.panel.querySelector<HTMLElement>('[data-decision-filter][aria-pressed="true"]');
      target?.focus({ preventScroll: true });
      this.markedFocus = null;
    }
    return rows[0];
  }
}
