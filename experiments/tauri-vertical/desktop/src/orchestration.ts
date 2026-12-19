type Status = { orchestrationUiVersion?: number; sessions?: Pick<Session, 'id' | 'status' | 'codex'>[]; generation: string; orchestrationVersion?: number; orchestrationLaunchVersion?: number; orchestrationMessagingVersion?: number; orchestrationRevision?: number };
type Session = { id: string; kind: string; cwd: string | null; status: string; codex?: { generation: number } };
export type Tree = {
  revision: number;
  roots: { id: string; enabled: boolean; requiresConfirmation?: boolean; maxChildren: number; rootCwd: string }[];
  children: { id: string; parentId: string; rootId: string; provider: string; canonicalCwd: string; queue?: string; pending?: number; permissionPending?: boolean; launchUnknown?: boolean; withheld?: number; latestResult?: number; reviewedResult?: number }[];
};
export type Request = <T>(op: string, args: object) => Promise<T>;

export function supported(status: Status | null): status is Status & { orchestrationRevision: number } {
  return status?.orchestrationVersion === 1 && Number.isSafeInteger(status.orchestrationRevision)
    && status.orchestrationRevision! >= 0 && !!status.generation;
}

/** One read per revision. Ignore late replies from another profile or generation. */
export class Orchestration {
  tree: Tree | null = null;
  private snapshot: Tree | null = null;
  private rootProcesses = new Map<string, number | undefined>();
  private pending = '';
  private serial = 0;
  private generation = '';

  reset() {
    this.serial++;
    this.pending = this.generation = '';
    this.tree = this.snapshot = null;
    this.rootProcesses.clear();
  }

  async load(status: Status, request: Request) {
    if (!supported(status)) { this.reset(); return false; }
    if (status.generation !== this.generation) { this.reset(); this.generation = status.generation; }

    const messaging = status.orchestrationLaunchVersion === 1 && status.orchestrationMessagingVersion === 1;
    const key = String(status.orchestrationRevision);
    if (this.pending === key) return false;
    if (this.snapshot && this.snapshot.revision >= status.orchestrationRevision) {
      // A cached grant must never appear to follow a resumed process.
      let changed = false;
      for (const root of this.snapshot.roots) {
        if (!root.enabled || !this.rootProcesses.has(root.id)) continue;
        const session = status.sessions?.find(s => s.id === root.id);
        if (session?.codex?.generation !== this.rootProcesses.get(root.id) || session?.status !== 'running') {
          changed = true;
          root.enabled = false;
          root.requiresConfirmation = true;
        }
      }
      if (changed) this.snapshot = { ...this.snapshot };
      this.tree = messaging ? this.snapshot : withoutQueue(this.snapshot);
      return changed;
    }
    const serial = ++this.serial;
    this.pending = key;
    try {
      const tree = await request<Tree>('orchestration_tree', {});
      if (serial !== this.serial || !Number.isSafeInteger(tree.revision) || tree.revision < status.orchestrationRevision
        || !Array.isArray(tree.roots) || !Array.isArray(tree.children)) return false;
      this.rootProcesses = new Map(status.sessions?.map(s => [s.id, s.codex?.generation]));
      this.snapshot = tree;
      this.tree = messaging ? tree : withoutQueue(tree);
      return true;
    } finally {
      if (serial === this.serial) this.pending = '';
    }
  }

  change(status: Status | null, session: Session, quota: number) {
    if (!supported(status) || this.generation !== status.generation || !this.tree || this.tree.revision < status.orchestrationRevision
      || this.tree.children.some(c => c.id === session.id)) return null;
    const root = this.tree.roots.find(r => r.id === session.id);
    const enabled = !root?.enabled;
    if (enabled && status.orchestrationLaunchVersion === 1 && (session.kind !== 'codex' || !session.codex)) return null;
    if (enabled && (!quota || !session.cwd || session.status !== 'running' || !['codex', 'claude'].includes(session.kind))) return null;
    const generation = session.codex ? `${status.generation}:${session.codex.generation}` : status.generation;
    return { id: session.id, generation, enabled, maxChildren: enabled ? quota : root!.maxChildren };
  }

  async set(request: Request, args: NonNullable<ReturnType<Orchestration['change']>>) {
    const { id, generation, enabled, maxChildren } = args;
    const result = await request<{ id: string; enabled: boolean; maxChildren: number; revision: number }>(
      'orchestration_set', { id, generation, enabled, maxChildren });
    // Older runners can reuse the same revision after confirmation.
    if (!this.snapshot || result.revision <= this.snapshot.revision) this.reset();
    if (result.id !== id || result.enabled !== enabled || result.maxChildren !== maxChildren) throw new Error('La autorización no se pudo verificar.');
    return result;
  }
}

function withoutQueue(tree: Tree): Tree {
  return { ...tree, children: tree.children.map(({ queue, ...child }) => child) };
}

export function uiSupported(status: Status | null) {
  return supported(status) && status.orchestrationLaunchVersion === 1 &&
    status.orchestrationMessagingVersion === 1 && status.orchestrationUiVersion === 1;
}

export type Child = Tree['children'][number];
export function childCauses(child: Child) {
  const causes = [];
  if (child.permissionPending || child.queue === 'permission_pending') causes.push({ key: 'permission', reason: 'Permiso pendiente' });
  if (child.queue === 'uncertain') causes.push({ key: 'delivery', reason: 'Entrega incierta' });
  if (child.launchUnknown) causes.push({ key: 'launch', reason: 'Lanzamiento incierto' });
  if (child.withheld) causes.push({ key: 'withheld:' + child.withheld, reason: 'Resultado retenido por posible secreto' });
  if (child.latestResult && child.latestResult > (child.reviewedResult ?? 0))
    causes.push({ key: 'result:' + child.latestResult, reason: 'Resultado pendiente de revisión' });
  return causes;
}

export type Receipt = { id: string; kind: 'message' | 'result'; state: string; reason?: string; result?: string; resultCursor?: number; untrusted?: boolean };
type Detail = { id: string; generation: string; items: Receipt[]; nextCursor: number; hasMore: boolean };
export async function readDetail(request: Request, id: string, after: number) {
  const page = await request<Detail>('orchestration_detail', { id, after, limit: 16 });
  if (page.id !== id || !page.generation || !Array.isArray(page.items) ||
    (page.hasMore && (!Number.isSafeInteger(page.nextCursor) || page.nextCursor <= after))) throw new Error('Detalle inválido');
  return page;
}

export async function reviewResult(request: Request, id: string, generation: string, cursor: number) {
  const reply = await request<{ id: string; cursor: number }>('orchestration_review_result', { id, generation, cursor });
  if (reply.id !== id || reply.cursor !== cursor) throw new Error('Revisión sin confirmar');
}

export async function cancelPending(request: Request, id: string, generation: string, item: Receipt) {
  if (item.kind !== 'message' || item.state !== 'queued') throw new Error('Mensaje fuera de cola');
  const messageId = item.id;
  const reply = await request<{ id: string; messageId: string; reason: string }>('orchestration_cancel_pending', { id, messageId, generation });
  if (reply.id !== id || reply.messageId !== messageId || reply.reason !== 'cancelled') throw new Error('Cancelación sin confirmar');
}
