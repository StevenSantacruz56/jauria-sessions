/**
 * Stable `requestId` for the Pulso `link` writes the window makes on its own
 * (1.4.1): a continued conversation inheriting its links (Historial and the
 * Pulso panel use the same id, so the second is a receipt, not a duplicate)
 * and the project chosen in «Nueva sesión» (same id on retries).
 *
 * Pulso accepts identifiers of at most 80 characters from `[A-Za-z0-9_.-]`
 * (runner `pulso_store.rs`, `id()`). The historical composed id is kept as is
 * when it fits, so receipts already confirmed keep matching; with real
 * session and project ids it does not fit, and the id becomes a versioned
 * prefix plus the SHA-256 of an unambiguous encoding of the same parts.
 *
 * Async on purpose: every caller is already inside an async flow that awaits
 * Pulso, and `crypto.subtle` (same secure context as `crypto.randomUUID`,
 * which the window already needs) avoids carrying a hand-written SHA-256.
 */
export type LinkOperation = 'resume' | 'new-session';
export type LinkTarget = 'project' | 'item';

/** Pulso's identifier limit (runner `pulso_store.rs`). */
export const PULSO_ID_MAX = 80;
export const PULSO_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;

const PREFIX: Record<LinkOperation, string> = { resume: 'rl1', 'new-session': 'nl1' };

/** The id used before 1.4.1 (it may exceed the limit). */
export function legacyLinkRequestId(operation: LinkOperation, sessionId: string, target: LinkTarget, targetId: string) {
  return operation === 'resume' ? `resume-link-${sessionId}-${target}-${targetId}` : `new-session-link-${sessionId}-${targetId}`;
}

export async function linkRequestId(operation: LinkOperation, sessionId: string, target: LinkTarget, targetId: string): Promise<string> {
  const legacy = legacyLinkRequestId(operation, sessionId, target, targetId);
  if (legacy.length <= PULSO_ID_MAX) return legacy;
  const bytes = new TextEncoder().encode(JSON.stringify([operation, sessionId, target, targetId]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `${PREFIX[operation]}-${Array.from(digest, b => b.toString(16).padStart(2, '0')).join('')}`;
}
