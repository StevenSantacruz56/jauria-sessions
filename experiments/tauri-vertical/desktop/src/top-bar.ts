import { paintAgentIndicator, providerBadge } from './agent-list';
import type { ActivityKind } from './session-activity';
import { category } from './session-lifecycle';
import { icon } from './ui';

/**
 * Top bar (42 px): one raised tab per open session (and Sin confirmar), in runner order. A tab
 * selects its session in the focused pane, like a sidebar row. Sessions shown
 * in a pane keep their tab even after they close, so the bar always names
 * what is on screen. Overflow scrolls horizontally inside the strip.
 * 1.4.3: the «×» of a tab hides it (hidden-tabs.ts); the session keeps running.
 * A hidden session has no tab unless it is on screen.
 */
export type TabSession = { id: string; title: string; kind: string; status: string };
export type SessionTab = { id: string; title: string; kind: string; activity: ActivityKind; label: string; current: boolean; shown: boolean };


export function sessionTabs(sessions: readonly TabSession[], shownIds: readonly (string | null)[], currentId: string | null | undefined,
  activityOf: (id: string) => { kind: ActivityKind; label: string } | undefined, hidden: ReadonlySet<string> = new Set()): SessionTab[] {
  // A tab chooses a session for the focused pane: only Abiertas (with Sin confirmar) not hidden, plus whatever is on screen.
  return sessions.filter(s => (['open', 'unconfirmed'].includes(category(s.status)) && !hidden.has(s.id)) || shownIds.includes(s.id)).map(s => {
    const activity = activityOf(s.id);
    return { id: s.id, title: s.title, kind: s.kind, activity: activity?.kind ?? 'unreported', label: activity?.label ?? '', current: s.id === currentId, shown: shownIds.includes(s.id) };
  });
}

const nextTab = (node: Element) => { let next = node.nextElementSibling; while (next && !next.classList.contains('session-tab')) next = next.nextElementSibling; return next as HTMLElement | null; };
export const hideTabTooltip = 'Ocultar pestaña (la sesión sigue abierta)';
/**
 * Keyed: each tab is a container with two sibling buttons (select and «×»,
 * never one inside the other) that stay mounted while metadata changes, and
 * their content is only written when it differs: WebKit drops a click whose
 * button content is rewritten between press and release.
 */
export function renderSessionTabs(host: HTMLElement, tabs: readonly SessionTab[], onSelect: (id: string) => void, onHide?: (id: string) => void) {
  const existing = new Map(Array.from(host.querySelectorAll<HTMLElement>('.session-tab')).map(tab => [tab.dataset.sessionId!, tab]));
  const order = tabs.map(tab => tab.id).join('\n');
  if (host.dataset.order !== order) {
    host.dataset.order = order;
    for (const [id, node] of existing) if (!tabs.some(tab => tab.id === id)) { node.remove(); existing.delete(id); }
    // Reconcile in place: only new or out-of-place tabs are inserted; a tab already in its
    // place is never moved, so it keeps keyboard focus and a press in progress.
    let cursor = host.querySelector<HTMLElement>(':scope > .session-tab');
    for (const tab of tabs) {
      let node = existing.get(tab.id);
      if (!node) {
        node = document.createElement('div'); node.className = 'session-tab'; node.dataset.sessionId = tab.id;
        node.innerHTML = '<button type="button" class="session-tab-select"><span class="provider-badge" aria-hidden="true"></span><span class="session-tab-title"></span><span class="agent-indicator" aria-hidden="true"></span><span class="sr-only session-tab-state"></span></button>'
          + `<button type="button" class="session-tab-close" title="${hideTabTooltip}">${icon('close')}</button>`;
        const id = tab.id;
        node.querySelector('.session-tab-select')!.addEventListener('click', () => onSelect(id));
        const close = node.querySelector<HTMLButtonElement>('.session-tab-close')!;
        close.hidden = !onHide;
        // A press on «×» leaves focus where it was (the terminal); the click alone acts.
        close.addEventListener('mousedown', event => event.preventDefault());
        close.addEventListener('click', event => { event.stopPropagation(); onHide?.(id); });
        existing.set(tab.id, node);
      }
      if (node === cursor) { cursor = nextTab(cursor); continue; }
      host.insertBefore(node, cursor);
    }
  }
  for (const tab of tabs) {
    const node = existing.get(tab.id)!;
    const button = node.querySelector<HTMLButtonElement>('.session-tab-select')!;
    if (button.getAttribute('aria-current') !== String(tab.current)) button.setAttribute('aria-current', String(tab.current));
    if (node.dataset.current !== String(tab.current)) node.dataset.current = String(tab.current);
    if (node.dataset.shown !== String(tab.shown)) node.dataset.shown = String(tab.shown);
    const badge = button.querySelector<HTMLElement>('.provider-badge')!; const provider = providerBadge(tab.kind);
    if (badge.dataset.provider !== provider.provider) { badge.dataset.provider = provider.provider; badge.textContent = provider.letter; }
    const title = button.querySelector('.session-tab-title')!; if (title.textContent !== tab.title) title.textContent = tab.title;
    paintAgentIndicator(button.querySelector<HTMLElement>('.agent-indicator')!, tab.activity, tab.label);
    const state = button.querySelector('.session-tab-state')!; const text = tab.label ? `, ${tab.label}` : '';
    if (state.textContent !== text) state.textContent = text;
    const tooltip = tab.label ? `${tab.title} · ${tab.label}` : tab.title;
    if (button.title !== tooltip) button.title = tooltip;
    const close = node.querySelector<HTMLButtonElement>('.session-tab-close')!; const closeLabel = `Ocultar pestaña de ${tab.title}`;
    if (close.getAttribute('aria-label') !== closeLabel) close.setAttribute('aria-label', closeLabel);
  }
  const current = tabs.find(tab => tab.current);
  if (current && host.dataset.current !== current.id) {
    host.dataset.current = current.id;
    // Scroll only the strip: scrollIntoView could also scroll clipped ancestors
    // (overflow: hidden is still programmatically scrollable) and move the terminal.
    const button = existing.get(current.id);
    if (button) {
      if (button.offsetLeft < host.scrollLeft) host.scrollLeft = Math.max(0, button.offsetLeft - 8);
      else if (button.offsetLeft + button.offsetWidth > host.scrollLeft + host.clientWidth) host.scrollLeft = button.offsetLeft + button.offsetWidth - host.clientWidth + 8;
    }
  }
}
