import type { Page } from 'playwright';
import type { Tree } from '../../src/orchestration.ts';

export type OrchestrationOptions = Partial<Tree> & { version?: number; confirm?: boolean; omitRevision?: boolean };

export async function installOrchestration(page: Page, options: OrchestrationOptions = {}) {
  await page.addInitScript(options => {
    const calls: string[] = [];
    const tree = { revision: options.revision ?? 0, roots: options.roots ?? [], children: options.children ?? [] };
    (window as any).orchestrationFixture = {
      calls, tree, confirm: options.confirm ?? false,
      status() {
        return options.version === undefined ? {} : { orchestrationVersion: options.version,
          ...(options.omitRevision ? {} : { orchestrationRevision: tree.revision }) };
      },
      rpc({ op, args }: any, status: () => any) {
        calls.push(op);
        if (!op.startsWith('orchestration_')) return;
        if (op === 'orchestration_tree') return { ok: true, result: structuredClone(tree) };
        if (op !== 'orchestration_set') throw new Error('Unknown orchestration operation');
        const { id, generation, enabled, maxChildren } = args;
        const snapshot = status();
        const s = snapshot.sessions.find((s: any) => s.id === id);
        if (!s || generation !== (s.codex ? `${snapshot.generation}:${s.codex.generation}` : snapshot.generation)
          || tree.children.some(c => c.id === id) || (enabled && (!this.confirm || s.status !== 'running'
          || !Number.isInteger(maxChildren) || maxChildren < 1 || maxChildren >= (snapshot.settings?.maxConcurrentSessions ?? 8))))
          return { ok: false, error: 'Autorización cancelada' };
        const previous = tree.roots.find(r => r.id === id);
        if (previous ? previous.enabled !== enabled || previous.maxChildren !== maxChildren : enabled) {
          tree.roots = tree.roots.filter(r => r.id !== id);
          tree.roots.push({ id, enabled, maxChildren, rootCwd: s.cwd });
          tree.revision++;
        }
        return { ok: true, result: { id, enabled, maxChildren, revision: tree.revision } };
      },
    };
    // Independent, empty restricted contract until the launch capability exists.
    (window as any).orchestrationMcp = { rpc() { throw new Error('Unknown restricted operation'); } };
  }, options);
}
