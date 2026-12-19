import type { Page } from 'playwright';
import type { Tree } from '../../src/orchestration.ts';

export type OrchestrationOptions = Partial<Tree> & { version?: number; launchVersion?: number; launchState?: 'reserved' | 'starting' | 'submitted' | 'failed' | 'unknown'; confirm?: boolean; omitRevision?: boolean };

export async function installOrchestration(page: Page, options: OrchestrationOptions = {}) {
  await page.addInitScript(options => {
    const calls: string[] = [];
    const structured = new Map<string, any>();
    const tree = { revision: options.revision ?? 0, roots: options.roots ?? [], children: options.children ?? [] };
    (window as any).orchestrationFixture = {
      calls, tree, confirm: options.confirm ?? false,
      status() {
        return { orchestrationLaunchVersion: options.launchVersion, orchestrationVersion: options.version,
          ...(options.omitRevision ? {} : { orchestrationRevision: tree.revision }) };
      },
      rpc({ op, args }: any, status: () => any) {
        calls.push(op);
        if (options.launchVersion === 1 && op === 'start_codex') {
          if (args.kind !== 'codex' || options.version !== 1 || options.omitRevision) throw new Error('Unsupported launch');
          const result = { ...args, status: 'running', transport: 'app-server', codex: { generation: 1, status: 'idle', nativeThreadId: args.id } };
          structured.set(args.id, result);
          return { ok: true, result };
        }
        if (op === 'codex_state' && structured.has(args.id)) return { ok: true, result: {
          ...structured.get(args.id).codex, sessionId: args.id, acceptingTurns: true, requests: [], turns: [], connectionStatus: 'running' } };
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
    const receipts = new Map<string, { payload: string; receipt: any }>();
    (window as any).orchestrationMcp = {
      calls: [] as string[],
      rpc(op: string, args: any, parent: string) {
        this.calls.push(op);
        if (!['orchestration_launch','orchestration_children','orchestration_receipt'].includes(op)) throw new Error('Unknown restricted operation');
        const root = tree.roots.find(r => r.id === parent && r.enabled);
        if (options.launchVersion !== 1 || !root || !structured.has(parent) || tree.children.some(c => c.id === parent)) throw new Error('Unauthorized');
        const children = tree.children.filter(c => c.parentId === parent);
        if (op === 'orchestration_children') return { children: children.map(c => ({ sessionId: c.id, status: 'running' })) };
        const key = JSON.stringify([parent, args.idempotencyKey]);
        const old = receipts.get(key);
        if (op === 'orchestration_receipt') {
          if (!old) throw new Error('Unknown receipt');
          return old.receipt;
        }
        const payload = JSON.stringify(args, Object.keys(args).sort());
        if (old) {
          if (old.payload !== payload) throw new Error('Conflict');
          return old.receipt;
        }
        if (args.provider !== 'codex' || children.length >= root.maxChildren || args.parentId) throw new Error('Denied');
        const id = 'child-' + (receipts.size + 1);
        const receipt = { operationId: 'op-' + id, sessionId: id, state: options.launchState ?? 'submitted', turnId: 'turn-' + id };
        receipts.set(key, { payload, receipt });
        tree.children.push({ id, parentId: parent, rootId: parent, provider: 'codex', canonicalCwd: root.rootCwd });
        tree.revision++;
        return receipt;
      }
    };
  }, options);
}
