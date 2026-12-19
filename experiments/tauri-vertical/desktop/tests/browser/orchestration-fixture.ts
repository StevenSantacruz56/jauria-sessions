import type { Page } from 'playwright';
import type { Tree } from '../../src/orchestration.ts';

export type OrchestrationOptions = Partial<Tree> & { version?: number; launchVersion?: number; messagingVersion?: number; queueState?: 'queued' | 'permission_pending' | 'suspended'; launchState?: 'reserved' | 'starting' | 'submitted' | 'failed' | 'unknown'; confirm?: boolean; omitRevision?: boolean };

export async function installOrchestration(page: Page, options: OrchestrationOptions = {}) {
  await page.addInitScript(options => {
    const calls: string[] = [];
    const structured = new Map<string, any>();
    const tree = { revision: options.revision ?? 0, roots: options.roots ?? [], children: options.children ?? [] };
    (window as any).orchestrationFixture = {
      calls, tree, confirm: options.confirm ?? false,
      status() {
        return { orchestrationMessagingVersion: options.messagingVersion, orchestrationLaunchVersion: options.launchVersion, orchestrationVersion: options.version,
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
    const messages = new Map<string, any>();
    const results = new Map<string, any>();
    const reports = new Map<string, any>();
    const queues = new Map<string, { messageId: string; state: string; turnId?: string }[]>();
    const active = new Map<string, string>();
    const events = new Map<string, any[]>();
    (window as any).orchestrationMcp = {
      complete(sessionId: string, turnId: string, outcome = 'completed') {
        if (active.get(sessionId) !== turnId) return;
        const history = events.get(sessionId) ?? [];
        if (history.some(e => e.turnId === turnId)) return;
        history.push({ state: 'completed', cursor: history.length + 1, turnId, outcome });
        events.set(sessionId, history);
        active.delete(sessionId);
        const queue = queues.get(sessionId);
        const child = tree.children.find(c => c.id === sessionId);
        if (!child || !queue?.length || child.queue !== 'queued'
          || !tree.roots.some(r => r.id === child.parentId && r.enabled)
          || !['completed', 'failed'].includes(outcome)) return;
        const next = queue.shift()!;
        next.turnId = 'turn-' + next.messageId;
        next.state = 'delivered';
        active.set(sessionId, next.turnId);
        if (!queue.length) delete child.queue;
        tree.revision++;
      },
      calls: [] as string[],
      rpc(op: string, args: any, parent: string) {
        this.calls.push(op);
        const messaging = ['orchestration_send','orchestration_wait','orchestration_report','orchestration_results'].includes(op);
        if (messaging && options.messagingVersion !== 1) throw new Error('Unsupported messaging');
        const reporter = op === 'orchestration_report' && tree.children.find(c => c.id === parent);
        if (reporter) parent = reporter.parentId;
        if (!messaging && !['orchestration_launch','orchestration_children','orchestration_receipt'].includes(op)) throw new Error('Unknown restricted operation');
        const root = tree.roots.find(r => r.id === parent && r.enabled);
        if (options.launchVersion !== 1 || !root || !structured.has(parent) || tree.children.some(c => c.id === parent)) throw new Error('Unauthorized');
        const children = tree.children.filter(c => c.parentId === parent);
        if (messaging) {
          const child = reporter || children.find(c => c.id === args.sessionId);
          if (!child || args.parentId) throw new Error('Unauthorized');
          const id = child.id;
          const state = options.queueState ?? 'queued';
          if (op === 'orchestration_wait') return events.get(id)?.find(e => e.cursor > args.afterEvent)
            ?? { state: state === 'queued' ? 'timed_out' : state, cursor: args.afterEvent };
          if (op === 'orchestration_results') {
            const item = results.get(id);
            const found = item && !args.after;
            const truncated = !!found && new TextEncoder().encode(item.result).length > args.maxBytes;
            return { items: found && !truncated ? [item] : [], nextCursor: found && !truncated ? 1 : args.after, truncated };
          }
          if (op === 'orchestration_report') {
            if (!reporter || args.sessionId || !active.has(id) || !['current',active.get(id)].includes(args.turnId)) throw new Error('Denied');
            const key = JSON.stringify([id, args.idempotencyKey]);
            const payload = JSON.stringify(args);
            if (results.has(id) && reports.get(key) !== payload) throw new Error('Conflict');
            reports.set(key, payload);
            results.set(id, { turnId: active.get(id), status: args.status, result: args.result, untrusted: true });
            return { resultId: 'result-' + id, accepted: true };
          }
          const key = JSON.stringify([parent, args.idempotencyKey]);
          if (messages.has(key) && messages.get(key).payload !== JSON.stringify(args)) throw new Error('Conflict');
          if (!messages.has(key)) {
            const receipt = { messageId: 'm-' + messages.size, state };
            messages.set(key, { payload: JSON.stringify(args), receipt });
            const queue = queues.get(id) ?? [];
            if (state === 'queued') queue.push(receipt);
            queues.set(id, queue);
            child.queue = state === 'suspended' ? 'uncertain' : state;
            tree.revision++;
          }
          return { ...messages.get(key).receipt };
        }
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
        active.set(id, receipt.turnId);
        tree.children.push({ id, parentId: parent, rootId: parent, provider: 'codex', canonicalCwd: root.rootCwd });
        tree.revision++;
        return receipt;
      }
    };
  }, options);
}
