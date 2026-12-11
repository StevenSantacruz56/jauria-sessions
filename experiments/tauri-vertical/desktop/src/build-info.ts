/**
 * Build identity of the app and the runner (1.4.3). Both build scripts write a short hash (10
 * characters), `-dirty` when the checkout had changes, or "unknown". Pure.
 */
export function buildCommit(value: unknown): string {
  return typeof value === 'string' && /^[0-9a-f]{4,40}(?:-dirty)?$/i.test(value) ? value.toLowerCase() : 'unknown';
}
/** Two builds differ when both hashes are known and are not the same commit (`-dirty` aside). */
export function commitsDiffer(app: string, runner: string): boolean {
  if (app === 'unknown' || runner === 'unknown') return false;
  const hash = (value: string) => value.replace(/-dirty$/, '');
  const [a, b] = [hash(app), hash(runner)];
  return !(a.startsWith(b) || b.startsWith(a));
}
/** «commit 0123456789», «commit sin registrar». */
export function commitLabel(value: string): string { return value === 'unknown' ? 'commit sin registrar' : `commit ${value}`; }
