import { installOrchestration, type OrchestrationOptions } from './orchestration-fixture.ts';
/** Shared synthetic Tauri boundary for the 1.4.0 sidebar, settings and floating
 * control suites. Real shell, CSS and xterm; no runner, provider or profile.
 * Counts every `resize` RPC, records `set_settings` and the native commands
 * (diagnostic, restart) so tests can assert what reached the boundary. */
import type { Page } from 'playwright';

export type WorkbenchOptions = {
  orchestration?: OrchestrationOptions;
  claudeTrust?: Record<string, 'trusted' | 'untrusted' | 'unknown'>;
  open?: number;
  closed?: number;
  projects?: number;
  runnerVersion?: string | null;
  settingsVersion?: 1 | 2 | null;
  restartConfirms?: boolean;
  kinds?: string[];
  /** Lifecycle (1.4.0): extra sessions appended after the generated ones (runner order = creation). */
  sessions?: any[];
  /** nativeResumeVersion 1 with native_binding/resume_native; ids with a registered Claude identity. */
  nativeResume?: boolean;
  bindings?: string[];
  failFirstBinding?: string;
  failHistory?: string;
  holdFirstHistory?: string;
  /** A structured turn finishes during the failed read, after the initial selection. */
  persistentAttention?: string;
  pendingApproval?: boolean;
  archive?: 'pages' | 'tail';
  nativeTurns?: string[];
  limit?: number;
  /** Pulso: links in sidebar_summary, main sessions per project, board cards with their session footer. */
  pulsoLinks?: any[];
  mainSessions?: Record<string, string>;
  boardItems?: any[];
  /** sidebar_summary says there are more projects than it lists; `link` fails for these targets. */
  summaryHasMore?: boolean;
  failLinks?: string[];
  /** Events already stored when the window connects (replayed as history); `seq` is assigned in order. */
  history?: { sessionId: string; kind: string; data: string }[];
  /** `telemetry` result («Uso y recursos»); `workbench.setTelemetry` replaces it later. Default `{}`. */
  telemetry?: any;
  /** `status.retention` (1.4.1 history space); `workbench.setRetention` replaces it later. Absent by default. */
  retention?: any;
  /** `confirm_history` acts as if macOS confirmed it: the session's output/provider events become one `purged` marker. */
  purgeConfirms?: boolean;
  /** Runner 1.4.1: announces `historyUsageVersion` and answers `history_usage`. */
  historyUsage?: boolean;
  /** Project ids in order (default `p0`, `p1`…): real profiles use 33–44 characters. */
  projectIds?: string[];
  /** Runner 1.4.1: announces `historyAutoPurgeVersion`, reports `settings.historyAutoPurge` and answers `set_history_auto_purge`. */
  historyAutoPurge?: boolean;
};

export async function installWorkbench(page: Page, options: WorkbenchOptions = {}) {
  await installOrchestration(page, options.orchestration);
  await page.addInitScript(options => {
    const w = window as any;
    const kinds = options.kinds ?? ['claude', 'codex', 'terminal'];
    const sessions: any[] = [];
    for (let i = 0; i < (options.open ?? 2); i++) sessions.push({ id: `open-${i}`, title: `Sesión abierta ${i + 1}`, kind: kinds[i % kinds.length], cwd: `/synthetic/open-${i}`, status: 'running', rows: 24, cols: 80 });
    for (let i = 0; i < (options.closed ?? 1); i++) sessions.push({ id: `closed-${i}`, title: `Historial ${i + 1}`, kind: kinds[i % kinds.length], cwd: `/synthetic/closed-${i}`, status: 'exited', rows: 24, cols: 80 });
    for (const extra of options.sessions ?? []) sessions.push({ rows: 24, cols: 80, ...extra });
    const projects = Array.from({ length: options.projects ?? 3 }, (_, i) => options.projectIds?.[i] ?? `p${i}`).map((id, i) => ({ id, title: `Proyecto sintético ${i + 1}`, mainSessionId: options.mainSessions?.[id] ?? null, done: i % 3, total: 4 }));
    const links: any[] = []; const linkCalls: any[] = [];
    let resumeMode: 'ok' | 'failed' | 'lost' = 'ok';
    const events: any[] = []; const resizes: any[] = []; const inputs: any[] = []; const calls: any[] = []; const native: any[] = [];
    let settings: any = { schemaVersion: 2, maxConcurrentSessions: options.limit ?? 8, maxSupportedSessions: 8, pulsoAutoAccess: true };
    if (options.settingsVersion === 1) settings = { schemaVersion: 1, maxConcurrentSessions: 8, maxSupportedSessions: 8 };
    else if (options.historyAutoPurge) settings.historyAutoPurge = true;
    const out = (sessionId: string, data: string) => events.push({ seq: events.length + 1, sessionId, kind: 'output', data: btoa(unescape(encodeURIComponent(data))) });
    for (const event of options.history ?? []) events.push({ seq: events.length + 1, ...event });
    const agent = options.persistentAttention ? { epoch: 1, alertSeq: 0, seenSeq: 0, pending: {} } : undefined;
    if (agent) {
      const session = sessions.find(s => s.id === options.persistentAttention);
      session.agent = agent;
      if (options.pendingApproval) {
        agent.pending = { permission: { seq: ++agent.alertSeq, frame: null, requestId: 'approval', generation: session.codex.generation } };
      }
      Object.defineProperty(document, 'hasFocus', { value: () => true });
    }
    const finishTurn = () => {
      if (agent) agent.pending = { finished: { seq: ++agent.alertSeq, frame: null } };
    };
    const status = () => structuredClone({ ...w.orchestrationFixture.status(), pid: 77, generation: 'workbench', ...(options.runnerVersion === null ? {} : { runnerVersion: options.runnerVersion ?? '1.4.0' }),
      pulsoVersion: 1, pulsoBoardVersion: 1, pulsoAvailable: true, pulsoSummaryVersion: 1, pulsoRevisionVersion: 1, pulsoRevision: 1,
      ...(agent ? { agentAttentionVersion: 1, agentAttention: { hasMore: false, durable: true, maxAgents: 128,
        pendingSessions: Number(agent.alertSeq > 0), pendingAlerts: Number(agent.alertSeq > 0) } } : {}),
      ...(options.archive ? { sessionEventsVersion: 1 } : {}), ...(options.archive === 'tail' ? { sessionTailVersion: 1 } : {}),
      normalTerminalVersion: 1, sessionRenameVersion: 1, ...(options.nativeResume ? { nativeResumeVersion: 1, pulsoBoardCardsVersion: 1 } : {}), telemetryVersion: 1, codexVersion: 1, terminalSessionVersion: 1, claudeNativeConfigVersion: 1, terminalStreamVersion: undefined, nativePermissionsVersion: 1,
      ...(options.settingsVersion === null ? {} : { settingsVersion: options.settingsVersion ?? 2, settings }), ...(retention ? { retention } : {}), ...(options.historyUsage ? { historyUsageVersion: 1 } : {}), ...(options.historyAutoPurge ? { historyAutoPurgeVersion: 1 } : {}), sessions, lastSeq: events.length });
    let retention: any = options.retention;
    let failNextStart: { error: string; blockingSessionId?: string } | false = false; let stopMode: 'stopped' | 'needs_attention' | 'hang' | 'reject' = 'stopped';
    let telemetry: any = options.telemetry ?? {};
    const claudeTrust = { ...options.claudeTrust };
    const heldTrust = new Set<string>();
    const trustReleases = new Map<string, () => void>();
    let tools: any[] = [{ tool: 'claude', available: true, version: '2.1.325 (Claude Code)', path: '/synthetic/bin/claude' }, { tool: 'codex', available: false }];
    w.workbench = {
      provider(sessionId: string, method: string, params: unknown) {
        return events.push({ seq: events.length + 1, sessionId, kind: 'provider', data: JSON.stringify({ method, params }) });
      },
      finishTurn, restoreHistory() { options.failHistory = undefined; }, reads: [], unexpected: [], out, resizes, inputs, calls, native, sessions, links, linkCalls, resumeMode(mode: typeof resumeMode) { resumeMode = mode; },
      setTelemetry(value: any) { telemetry = value; }, setRetention(value: any) { retention = value; }, get retention() { return retention; },
      remove(id: string) { const index = sessions.findIndex(s => s.id === id); if (index >= 0) sessions.splice(index, 1); }, get settings() { return settings; },
      setStatus(id: string, value: string) { sessions.find(s => s.id === id).status = value; }, setTitle(id: string, value: string) { sessions.find(s => s.id === id).title = value; }, failStart(error = 'No se pudo abrir la carpeta sintética.', blockingSessionId?: string) { failNextStart = { error, blockingSessionId }; },
      /** Nueva sesión: CLI probe result, the folder «Elegir otra carpeta…» returns, links that fail. */
      setTools(list: any[]) { tools = list; }, archive(id: string) { (projects.find(p => p.id === id) as any).archived = true; }, nextDirectory: null as string | null, failLinks: [...(options.failLinks ?? [])], stopMode(mode: typeof stopMode) { stopMode = mode; },
      setClaudeTrust(cwd: string, value: 'trusted' | 'untrusted' | 'unknown') { claudeTrust[cwd] = value; },
      holdClaudeTrust(cwd: string) { heldTrust.add(cwd); }, releaseClaudeTrust(cwd: string) { heldTrust.delete(cwd); trustReleases.get(cwd)?.(); trustReleases.delete(cwd); } };
    w.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'main' } }, async invoke(cmd: string, a: any) {
      if (cmd === 'confirm_codex_permission') { w.orchestrationFixture.calls.push(cmd); throw new Error('Unexpected approval'); }
      if (cmd === 'connect_runner') { native.push(cmd); return { dataDir: '/synthetic-profile', socket: '/synthetic.sock', status: status(), smoke: false }; }
      if (cmd === 'probe_tools') {
        w.workbench.probes = (w.workbench.probes ?? 0) + 1; const result = structuredClone(tools);
        // holdProbe: this reply (computed now) waits until w.workbench.releaseProbe() — an older check arriving last.
        if (w.workbench.holdProbe) { w.workbench.holdProbe = false; await new Promise(resolve => { w.workbench.releaseProbe = resolve; }); }
        return result;
      }
      if (cmd === 'select_directory') return w.workbench.nextDirectory;
      if (cmd === 'home_directory') return '/synthetic-home';
      if (cmd === 'claude_folder_trust') { native.push([cmd, a.cwd]); if (heldTrust.has(a.cwd)) await new Promise<void>(resolve => trustReleases.set(a.cwd, resolve)); return claudeTrust[a.cwd] ?? 'trusted'; }
      if (cmd.startsWith('plugin:')) return cmd === 'plugin:event|listen' ? 1 : cmd === 'plugin:notification|is_permission_granted' ? false : undefined;
      if (cmd === 'record_ui_evidence') return;
      if (cmd === 'preview_diagnostic') { native.push(cmd); return { previewId: 'preview-1', content: '{"product":"Jauria","sessions":{"open":2}}' }; }
      if (cmd === 'export_diagnostic') { native.push([cmd, a.previewId]); return true; }
      if (cmd === 'restart_runner') { native.push(cmd); return !!options.restartConfirms; }
      if (cmd === 'confirm_history') {
        native.push([cmd, a.op, a.args.id]);
        if (!options.purgeConfirms) return { ok: false, error: 'Cancelado' };
        const removed = events.filter(e => e.sessionId === a.args.id && (e.kind === 'output' || e.kind === 'provider'));
        const freedBytes = removed.reduce((n: number, e: any) => n + e.data.length, 0);
        if (removed.length) {
          for (const e of removed.slice(0, -1)) { e.kind = 'state'; e.data = JSON.stringify({ id: e.sessionId }); }
          Object.assign(removed.at(-1), { kind: 'purged', data: JSON.stringify({ firstSeq: removed[0].seq, lastSeq: removed.at(-1).seq, reason: 'explicit_history_purge' }) });
        }
        if (retention) retention = { ...retention, eventRows: retention.eventRows - removed.length, outputEncodedBytes: Math.max(0, retention.outputEncodedBytes - freedBytes), outputRejected: false, atCapacity: false };
        return { ok: true, result: { freedRetainedEventRows: removed.length } };
      }
      if (cmd === 'pulso_request') {
        calls.push(a.op);
        if (a.op === 'sidebar_summary') return { ok: true, result: a.args.ifRevision === 1 ? { revision: 1, unchanged: true } : { revision: 1, projects: structuredClone(projects), hasMore: !!options.summaryHasMore, pendingOpen: 2, links: structuredClone(options.pulsoLinks ?? []), linksTruncated: false } };
        if (a.op === 'project') { const p = projects.find(p => p.id === a.args.id); return p ? { ok: true, result: { project: { id: p.id, title: p.title, plan: '', mainSessionId: p.mainSessionId, revision: 1, archived: !!(p as any).archived, createdAt: 1, updatedAt: 1 } } } : { ok: false, error: 'not found or not authorized' }; }
        // Pulso's identifier rule (runner pulso_store.rs `id()`): at most 80 characters of [A-Za-z0-9_.-].
        if (a.op === 'link' && !(typeof a.args.requestId === 'string' && a.args.requestId.length <= 80 && /^[A-Za-z0-9_.-]+$/.test(a.args.requestId))) return { ok: false, error: 'invalid requestId length' };
        if (a.op === 'link' && w.workbench.failLinks.includes(a.args.projectId ?? a.args.itemId)) return { ok: false, error: 'Pulso no confirmó el vínculo sintético.' };
        if (a.op === 'link') {
          // Like Pulso's receipts: a repeated requestId with the same body returns the same link; another body is refused.
          linkCalls.push(structuredClone(a.args));
          const index = links.findIndex(l => l.requestId === a.args.requestId);
          if (index >= 0) return JSON.stringify(links[index]) === JSON.stringify(a.args) ? { ok: true, result: { link: { id: `link-${index + 1}`, ...a.args } } } : { ok: false, error: 'requestId reused with another body' };
          links.push(structuredClone(a.args)); return { ok: true, result: { link: { id: `link-${links.length}`, ...a.args } } };
        }
        if (a.op === 'revision') return { ok: true, result: { revision: 1 } };
        if (a.op === 'projects' && a.args.archived === true) return { ok: true, result: { projects: [], revision: 1, totalCount: 0, hasMore: false } };
        if (a.op === 'projects') return { ok: true, result: { projects: projects.map(p => ({ id: p.id, title: p.title, plan: '', mainSessionId: null, revision: 1, archived: false, createdAt: 1, updatedAt: 1 })), revision: 1, totalCount: projects.length, hasMore: false } };
        if (a.op === 'policies') return { ok: true, result: { policies: [] } };
        if (a.op === 'links') return { ok: true, result: { links: links.filter(l => l.projectId === a.args.projectId).map((l, i) => ({ id: `link-${i + 1}`, ...l })) } };
        if (a.op === 'board') return { ok: true, result: { revision: 1, columns: Object.fromEntries(['todo', 'doing', 'waiting', 'done'].map(s => [s, { items: s === 'doing' ? structuredClone((options.boardItems ?? []).filter((item: any) => item.projectId === a.args.projectId)) : [], totalCount: 0, hasMore: false }])) } };
        if (a.op === 'items') return { ok: true, result: { items: [], revision: 1, totalCount: 0, hasMore: false } };
        return { ok: false, error: 'unexpected' };
      }
      if (cmd === 'runner_request') {
        if (['orchestration_launch','orchestration_children','orchestration_receipt','orchestration_send','orchestration_wait','orchestration_report','orchestration_results'].includes(a.op)) {
          w.orchestrationFixture.calls.push(a.op);
          throw new Error('Restricted operation on bridge');
        }
        const orchestrationReply = (window as any).orchestrationFixture.rpc(a, status);
        if (orchestrationReply?.ok && a.op === 'start_codex') sessions.push(structuredClone(orchestrationReply.result));
        if (orchestrationReply) return orchestrationReply;
        calls.push(a.op);
        if (options.archive && (a.op === 'session_events' || (a.op === 'session_tail_start' && options.archive === 'tail'))) {
          w.workbench.reads.push([a.op, a.args.id]);
          if (a.op === 'session_events' && options.holdFirstHistory === a.args.id) {
            options.holdFirstHistory = undefined;
            await new Promise<void>(resolve => { w.workbench.releaseHistory = resolve; });
            return { ok: false, error: 'Runner no disponible' };
          }
          if (a.op === 'session_events' && options.failHistory === a.args.id) {
            if (agent?.alertSeq === 0) finishTurn();
            return { ok: false, error: 'Lectura rechazada' };
          }
          const rows = events.filter(e => e.sessionId === a.args.id && e.seq > (a.args.after ?? 0));
          return { ok: true, result: a.op === 'session_tail_start'
            ? { after: 0, skippedBytes: 0, skippedFrames: 0, totalBytes: rows.reduce((sum, e) => sum + e.data.length, 0) }
            : { events: rows.slice(0, a.args.limit), hasMore: rows.length > a.args.limit } };
        }
        if (options.pendingApproval && a.op === 'codex_state' && a.args.id === options.persistentAttention) {
          const s = sessions.find(s => s.id === a.args.id);
          const turn = { turnId: 'turn', attemptId: 'attempt', generation: s.codex.generation, status: 'running', nativeTurnId: 'native' };
          return { ok: true, result: { sessionId: s.id, ...s.codex, connectionStatus: s.status, acceptingTurns: false,
            turns: [turn], requests: [{ ...turn, id: 'approval', method: 'item/commandExecution/requestApproval', status: 'pending' }] } };
        }
        if (options.nativeTurns && (a.op === 'codex_state' || a.op === 'codex_resume')) {
          const s = sessions.find(s => s.id === a.args.id);
          if (a.op === 'codex_resume') {
            native.push([a.op, structuredClone(a.args)]);
            s.status = 'running'; s.codex.generation++; s.codex.status = 'idle';
          }
          return { ok: true, result: { sessionId: s.id, ...s.codex, connectionStatus: s.status, hasNativeTurns: options.nativeTurns.includes(s.id), turns: [], requests: [] } };
        }
        if (agent && a.op === 'mark_seen') return { ok: false, error: 'No se permite marcar visto durante la recuperación' };
        if (a.op === 'status') return { ok: true, result: status() };
        if (a.op === 'telemetry') return { ok: true, result: structuredClone(typeof telemetry === 'function' ? telemetry() : telemetry) };
        if (a.op === 'refresh_quotas') return { ok: true, result: { refreshing: true } };
        if (a.op === 'history_usage' && options.historyUsage) {
          const by = new Map<string, { id: string; rows: number; bytes: number }>();
          for (const e of events) if (e.kind === 'output' || e.kind === 'provider') { const u = by.get(e.sessionId) ?? { id: e.sessionId, rows: 0, bytes: 0 }; u.rows++; u.bytes += e.data.length; by.set(e.sessionId, u); }
          return { ok: true, result: { sessions: [...by.values()] } };
        }
        if (a.op === 'events') return { ok: true, result: { events: events.filter(e => e.seq > a.args.after).slice(0, a.args.limit ?? 64), lastSeq: events.length, hasMore: false } };
        if (a.op === 'get_settings') return { ok: true, result: structuredClone(settings) };
        if (a.op === 'set_history_auto_purge' && options.historyAutoPurge) { native.push(['set_history_auto_purge', a.args.enabled]); settings = { ...settings, historyAutoPurge: a.args.enabled }; return { ok: true, result: structuredClone(settings) }; }
        if (a.op === 'set_settings') { native.push(['set_settings', structuredClone(a.args)]); settings = { ...settings, ...a.args }; return { ok: true, result: structuredClone(settings) }; }
        if (a.op === 'resize') { resizes.push(structuredClone(a.args)); const s = sessions.find(s => s.id === a.args.id); if (s) { s.cols = a.args.cols; s.rows = a.args.rows; } return { ok: true, result: { cols: a.args.cols, rows: a.args.rows } }; }
        if (a.op === 'input') { inputs.push(structuredClone(a.args)); return { ok: true, result: {} }; }
        if (a.op === 'native_binding' && options.failFirstBinding === a.args.id) {
          options.failFirstBinding = undefined;
          return { ok: false, error: 'Identidad sin respuesta' };
        }
        if (a.op === 'native_binding') return { ok: true, result: { binding: (options.bindings ?? []).includes(a.args.id) ? { provider: 'claude', conversationId: `conv-${a.args.id}`, source: 'reserved', resumedFrom: null } : null, activeSessionId: null } };
        if (a.op === 'resume_native') {
          native.push(['resume_native', a.args.sourceId, a.args.id]);
          // The runner's exact repetition rule: the same id returns the same row (also a failed one).
          const existing = sessions.find(s => s.id === a.args.id); if (existing) return { ok: true, result: structuredClone(existing) };
          const from = sessions.find(s => s.id === a.args.sourceId);
          const s = { id: a.args.id, title: from.title, kind: 'claude', cwd: from.cwd, status: resumeMode === 'failed' ? 'failed' : 'starting', pid: 900, rows: a.args.rows, cols: a.args.cols };
          sessions.push(s);
          if (resumeMode === 'lost') throw new Error('Respuesta perdida');
          return { ok: true, result: structuredClone(s) };
        }
        if (a.op === 'interrupt') return { ok: true, result: {} };
        if (a.op === 'stop') {
          native.push(['stop', a.args.id]);
          if (stopMode === 'hang') return new Promise(() => {});
          if (stopMode === 'reject') return { ok: false, error: 'El runner rechazó la parada sintética.' };
          const s = sessions.find(s => s.id === a.args.id); s.status = stopMode; return { ok: true, result: structuredClone(s) };
        }
        if (a.op === 'start' && w.workbench.holdStart) { w.workbench.holdStart = false; await new Promise(resolve => { w.workbench.releaseStart = resolve; }); }
        if (a.op === 'start') {
          if (failNextStart) { const failure = failNextStart; failNextStart = false; return { ok: false, ...failure }; }
          const s = { id: a.args.id, title: a.args.title, kind: a.args.kind, cwd: a.args.cwd ?? null, status: 'starting', rows: a.args.rows, cols: a.args.cols };
          sessions.push(s); return { ok: true, result: structuredClone(s) };
        }
      }
      w.workbench.unexpected.push([cmd, a?.op]);
      throw new Error(`Unexpected synthetic RPC ${cmd}:${a?.op ?? ''}`);
    }, transformCallback() { return 1; }, unregisterCallback() {} };
  }, options);
}

/**
 * 1.4.4: the shown terminals draw with WebGL by default. A suite that reads the
 * text or the style of `.xterm-rows` asks for the DOM renderer explicitly, with
 * the same local preference as Configuración → Dibujo del terminal.
 */
export const useDomRenderer = (page: Page) => page.addInitScript(() => { try { localStorage.setItem('aw-terminal-renderer', 'dom'); } catch { /* opaque origin */ } });

export async function workbenchReady(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#connection-state')?.textContent === 'Conectado');
  await page.waitForTimeout(500);
}
export const resizeCount = (page: Page) => page.evaluate(() => (window as any).workbench.resizes.length as number);
export const rect = (page: Page, selector: string) => page.evaluate(selector => {
  const node = document.querySelector(selector); if (!node) return null;
  const r = node.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
}, selector);
/** Every element matched is inside the viewport and not covered at its centre. */
export const visibleAt = (page: Page, selector: string) => page.evaluate(selector => {
  const node = document.querySelector<HTMLElement>(selector); if (!node) return 'missing';
  const r = node.getBoundingClientRect(); if (!r.width || !r.height) return 'empty';
  if (r.top < 0 || r.bottom > innerHeight + 0.5 || r.left < 0 || r.right > innerWidth + 0.5) return 'outside the window';
  const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return hit === node || node.contains(hit) ? 'ok' : `covered by ${(hit as HTMLElement | null)?.className || hit?.tagName}`;
}, selector);
