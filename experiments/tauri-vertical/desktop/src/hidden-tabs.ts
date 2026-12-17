import type { ActivityKind } from './session-activity';

/*
 * Hidden tabs (1.4.3): the «×» of a top-bar tab takes it off the bar. The
 * session keeps running and stays in the sidebar; nothing reaches the runner.
 * View metadata per profile, in the same local storage as the other view
 * preferences (agent grouping, sidebar layout). A tab comes back when the
 * person chooses its session (sidebar, alerts, palette, Pulso, pane picker),
 * when it is on screen in a pane, or when the session starts asking for the
 * person («Necesitan tu acción») after it was hidden. Ids of sessions the
 * connection does not know (runner list at connect plus sessions created
 * since) are dropped.
 */
export const hiddenTabsLimit = 512;
export type HiddenTabs = ReadonlySet<string>;
const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/\p{Cc}/u.test(value);

export function hiddenTabsKey(profile: string | null): string | null {
  return profile && profile.length <= 4096 ? `jauria:hidden-tabs:${profile}` : null;
}
export function readHiddenTabs(storage: Pick<Storage, 'getItem'>, profile: string | null): Set<string> {
  const result = new Set<string>();
  const key = hiddenTabsKey(profile); if (!key) return result;
  try {
    const value = JSON.parse(storage.getItem(key) ?? 'null');
    if (value?.schemaVersion !== 1 || !Array.isArray(value.ids)) return result;
    for (const id of value.ids.slice(-hiddenTabsLimit)) if (validId(id)) result.add(id);
  } catch { /* Optional view metadata: an unreadable value is an empty one. */ }
  return result;
}
export function saveHiddenTabs(storage: Pick<Storage, 'setItem' | 'removeItem'>, profile: string | null, hidden: HiddenTabs): void {
  const key = hiddenTabsKey(profile); if (!key) return;
  const ids = [...hidden].filter(validId).slice(-hiddenTabsLimit);
  try {
    if (!ids.length) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify({ schemaVersion: 1, ids }));
  } catch { /* Optional view metadata: it holds for this window. */ }
}

/** A new set with `id` hidden (most recent last, bounded), or the same set when nothing changes. */
export function withHiddenTab(hidden: HiddenTabs, id: string): HiddenTabs {
  if (!validId(id) || hidden.has(id)) return hidden;
  const next = [...hidden, id];
  return new Set(next.slice(-hiddenTabsLimit));
}
/** A new set without `ids`, or the same set when none of them was hidden. */
export function withoutHiddenTabs(hidden: HiddenTabs, ids: Iterable<string>): HiddenTabs {
  const drop = [...ids].filter(id => hidden.has(id)); if (!drop.length) return hidden;
  return new Set([...hidden].filter(id => !drop.includes(id)));
}
/** Only ids the runner still lists, or the same set when all of them are. */
export function pruneHiddenTabs(hidden: HiddenTabs, existing: Iterable<string>): HiddenTabs {
  const known = new Set(existing);
  return withoutHiddenTabs(hidden, [...hidden].filter(id => !known.has(id)));
}

/**
 * Hidden tabs whose session started asking for the person since it was hidden
 * (or since this window opened). `seen` keeps the last activity kind of each
 * hidden id and is updated in place: a session already asking when its tab was
 * hidden stays hidden until it stops asking and asks again.
 */
export function attentionReveals(hidden: HiddenTabs, seen: Map<string, ActivityKind | undefined>, kindOf: (id: string) => ActivityKind | undefined): string[] {
  const reveal: string[] = [];
  for (const id of [...seen.keys()]) if (!hidden.has(id)) seen.delete(id);
  for (const id of hidden) {
    const kind = kindOf(id);
    if (kind === 'needs' && seen.get(id) !== 'needs') reveal.push(id);
    seen.set(id, kind);
  }
  return reveal;
}

/**
 * The tab that takes the place of `id` in a pane: the next one to its right in
 * the bar, else the one to its left, skipping `exclude` (what the other pane
 * shows). null when no other tab is left.
 */
export function neighborTab(order: readonly string[], id: string, exclude: readonly (string | null)[] = []): string | null {
  const at = order.indexOf(id);
  const usable = (candidate: string) => candidate !== id && !exclude.includes(candidate);
  if (at < 0) return order.find(usable) ?? null;
  for (let i = at + 1; i < order.length; i++) if (usable(order[i])) return order[i];
  for (let i = at - 1; i >= 0; i--) if (usable(order[i])) return order[i];
  return null;
}
