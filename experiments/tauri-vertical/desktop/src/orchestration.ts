type Status = { sessions?: Pick<Session, 'id' | 'status' | 'codex'>[]; generation: string; orchestrationVersion?: number; orchestrationLaunchVersion?: number; orchestrationMessagingVersion?: number; orchestrationRevision?: number };
type Session = { id: string; kind: string; cwd: string | null; status: string; codex?: { generation: number } };
export type Tree = {
  revision: number;
  roots: { id: string; enabled: boolean; requiresConfirmation?: boolean; maxChildren: number; rootCwd: string }[];
  children: { id: string; parentId: string; rootId: string; provider: string; canonicalCwd: string; queue?: string }[];
};
type Request = <T>(op: string, args: object) => Promise<T>;

export function supported(status: Status | null): status is Status & { orchestrationRevision: number } {
  return status?.orchestrationVersion === 1 && Number.isSafeInteger(status.orchestrationRevision)
    && status.orchestrationRevision! >= 0 && !!status.generation;
}

/** One read per revision and process snapshot. Ignore late replies from another profile or generation. */
export class Orchestration {
  tree: Tree | null = null;
  private processes = '';
  private pending = '';
  private serial = 0;
  private generation = '';

  reset() {
    this.serial++;
    this.pending = this.generation = '';
    this.tree = null;
  }

  async load(status: Status, request: Request) {
    if (!supported(status)) { this.reset(); return false; }
    if (status.generation !== this.generation) { this.reset(); this.generation = status.generation; }
    // Resumes and exits change effective authority or ancestry without a history write.
    const messaging = status.orchestrationLaunchVersion === 1 && status.orchestrationMessagingVersion === 1;
    const processes = JSON.stringify([messaging, status.sessions?.map(s => [s.id, s.status, s.codex?.generation])]);
    const key = String(status.orchestrationRevision) + processes;
    if (this.pending === key || (this.tree && this.processes === processes && this.tree.revision >= status.orchestrationRevision)) return false;
    const serial = ++this.serial;
    this.pending = key;
    this.tree = null;
    try {
      const tree = await request<Tree>('orchestration_tree', {});
      if (serial !== this.serial || !Number.isSafeInteger(tree.revision) || tree.revision < status.orchestrationRevision
        || !Array.isArray(tree.roots) || !Array.isArray(tree.children)) return false;
      this.processes = processes;
      this.tree = messaging ? tree : { ...tree, children: tree.children.map(({ queue, ...child }) => child) };
      return true;
    } finally {
      if (serial === this.serial) this.pending = '';
    }
  }

  change(status: Status | null, session: Session, quota: number) {
    if (!supported(status) || this.generation !== status.generation || !this.tree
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
    // Discard in-flight reads too, even if a runner reuses a revision.
    this.reset();
    if (result.id !== id || result.enabled !== enabled || result.maxChildren !== maxChildren) throw new Error('La autorización no se pudo verificar.');
    return result;
  }
}
