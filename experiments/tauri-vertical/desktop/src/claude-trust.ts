/** `session`: the home folder, where Claude asks at every launch and never saves trust. */
export type ClaudeTrust = 'trusted' | 'untrusted' | 'unknown' | 'session';

export function trustNotice(kind: string | null, trust: ClaudeTrust): string | null {
  if (kind !== 'claude' || trust === 'trusted' || trust === 'session') return null;
  return trust === 'untrusted'
    ? 'Claude no confía en esta carpeta; su statusLine puede no funcionar.'
    : 'No se pudo confirmar la confianza de Claude en esta carpeta; su statusLine puede no funcionar.';
}

/** Keep the last result for painting; refresh it each time a folder is shown. */
export function createClaudeTrustLookup(read: (cwd: string) => Promise<unknown>, changed: () => void) {
  const values = new Map<string, ClaudeTrust>();
  const pending = new Map<string, Promise<ClaudeTrust>>();
  return {
    value(cwd: string): ClaudeTrust {
      if (!values.has(cwd) && !pending.has(cwd)) void this.check(cwd);
      return values.get(cwd) ?? 'unknown';
    },
    show(cwd: string): ClaudeTrust {
      void this.check(cwd);
      return values.get(cwd) ?? 'unknown';
    },
    check(cwd: string): Promise<ClaudeTrust> {
      const existing = pending.get(cwd); if (existing) return existing;
      const task = read(cwd).then(value => value === 'trusted' || value === 'untrusted' || value === 'session' ? value : 'unknown', () => 'unknown' as ClaudeTrust)
        .then(value => { values.set(cwd, value); pending.delete(cwd); changed(); return value; });
      pending.set(cwd, task); return task;
    },
  };
}
