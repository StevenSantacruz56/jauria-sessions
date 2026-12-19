import type { Attention } from './attention';
import { programStateLabel, type ProgramState } from './program-status';
import { isProviderSession, statusLabel, type WorkspaceSession } from './workspace';
import { endCause, processClosed } from './session-lifecycle';

/**
 * A confirmed process end that failed: status `failed`, or `exited` with a
 * non-zero exit code (`detail.exitCode`, or `detail.waitResult.exitCode` when
 * the runner wrapped the wait result; the only datum read). A stop (`stopped`,
 * Terminar or runner shutdown) is never a failure.
 */
export function exitFailure(session: { status: string; detail?: { [key: string]: unknown } | null }): { failed: boolean; code: number | null } {
  const detail = session.detail ?? {};
  const wait = (detail.waitResult ?? {}) as { exitCode?: unknown; signaled?: unknown };
  const raw = 'exitCode' in detail ? detail.exitCode : wait.exitCode;
  // A death by signal: the runner's code (1) is not the process's own, so it is a failure without a code.
  const signaled = detail.signaled === true || wait.signaled === true;
  if (signaled && session.status === 'exited') return { failed: true, code: null };
  const code = Number.isSafeInteger(raw) ? raw as number : null;
  return { failed: session.status === 'failed' || (session.status === 'exited' && code !== null && code !== 0), code };
}
/** «Proceso falló (código N)» or «Proceso terminó»: the end alert's text. */
export function endReason(session: { status: string; detail?: { [key: string]: unknown } | null }): string {
  const end = exitFailure(session);
  return end.failed ? (end.code !== null && end.code !== 0 ? `Proceso falló (código ${end.code})` : 'Proceso falló') : 'El proceso terminó';
}

export type ActivityKind ='needs' | 'notice' | 'finished' | 'working' | 'idle' | 'unreported' | 'closed';
const noSignal = 'Sin señal del proveedor';
export const seenPending = 'Vista, sigue pendiente';
export type ActivityFact = { cause?: string; kind: 'needs' | 'finished' | 'closed'; label: string; reason: string; origin: string };
/** Independent facts: an old finished turn can coexist with a later process end. */
export function activityFacts(session: WorkspaceSession & { transport?: string }, alert: Attention | undefined, agent: AgentActivityInput | null, programFinished = false): ActivityFact[] {
  const keys = alert?.keys ?? [];
  const has = (part: string) => keys.some(key => key.includes(part));
  const facts: ActivityFact[] = [];
  const structured = session.transport === 'app-server';
  const signal = structured ? 'evento estructurado de Codex' : 'señal declarada desde el terminal (OSC 7501)';
  const need = agent?.state === 'blocked' || agent?.state === 'error' || !!agent?.pending.needs || has(':program:needs');
  // Runner pending.permission records an unread arrival, not an outstanding request.
  const permission = has(':permissions:');
  if (permission) facts.push({ kind: 'needs', label: 'Necesita tu decisión', reason: alert?.allRequestsSeen ? seenPending : 'Permiso pendiente', origin: structured ? 'solicitud estructurada de Codex' : 'origen sin confirmar' });
  for (const cause of keys.filter(k => k.includes(':orchestration:'))) {
    const reason = cause.endsWith(':permission') ? 'Permiso pendiente' : cause.includes(':withheld:') ? 'Resultado retenido por posible secreto'
      : cause.includes(':orchestration:result:') ? 'Resultado pendiente de revisión'
      : cause.endsWith(':launch') ? 'Lanzamiento incierto' : 'Entrega incierta';
    facts.push({ cause, kind: 'needs', label: 'Revisar hija', reason, origin: 'orquestación de sesiones' });
  }
  if (need) facts.push({ kind: 'needs', label: 'Necesita tu decisión', reason: agent?.state === 'error' ? 'El agente informó un error' : 'El agente solicita atención', origin: signal });
  if (agent?.pending.finished || programFinished || has(':program:done')) facts.push({ kind: 'finished', label: 'Turno terminado', reason: 'El agente terminó su turno', origin: signal });
  if (session.status === 'released') facts.push({ kind: 'closed', label: 'Plaza liberada', reason: endCause(session.status), origin: 'liberación confirmada por Jauría' });
  else if (agent?.pending.ended || has(':signal:ended') || processClosed(session.status)) facts.push({ kind: 'closed', label: 'Proceso cerrado', reason: exitFailure(session).failed ? endReason(session) : endCause(session.status, session.detail) || endReason(session), origin: processClosed(session.status) ? 'estado final confirmado por el runner' : 'origen sin confirmar' });
  return facts;
}
function unreported(session: WorkspaceSession) {
  const label = session.status === 'running' && isProviderSession(session) ? noSignal : statusLabel(session.status);
  return { kind: 'unreported' as const, label, detail: 'Progreso no informado' };
}
export const activitySections: readonly { kind: ActivityKind; label: string }[] = [
  { kind: 'needs', label: 'Necesitan tu acción' },
  { kind: 'notice', label: 'Avisos' },
  // «Turno terminado» (1.4.3), not «Terminaron»: an agent that finished its turn is still open.
  { kind: 'finished', label: 'Turno terminado' },
  { kind: 'working', label: 'En curso' },
  { kind: 'idle', label: 'En espera' },
  { kind: 'unreported', label: noSignal },
  { kind: 'closed', label: 'Procesos cerrados' },
];

/** Program progress is explicit. A live PTY alone is never called working. */
export function sessionActivity(
  session: WorkspaceSession,
  alert: Attention | undefined,
  program: ProgramState | null,
  changedAt: number | null = null,
  now = Date.now(),
): { kind: ActivityKind; label: string; detail: string } {
  const keys = alert?.keys ?? [];
  const has = (part: string) => keys.some(key => key.includes(part));
  if (program === 'blocked' || program === 'error') return {
    kind: 'needs', label: program === 'error' ? 'Error del agente' : 'Solicita atención',
    detail: alert?.reason ?? programStateLabel(program),
  };
  if (has(':signal:ended') && exitFailure(session).failed) return { kind: 'needs', label: 'Proceso falló', detail: endReason(session) };
  if (has(':state:')) return { kind: 'needs', label: statusLabel(session.status), detail: alert!.reason };
  if (alert?.allRequestsSeen) return { kind: 'needs', label: seenPending, detail: alert.reason };
  if (has(':permissions:')) return { kind: 'needs', label: 'Permiso pendiente', detail: alert!.reason };
  if (has(':unconfirmed')) return { kind: 'needs', label: 'Sin confirmar', detail: alert!.reason };
  if (has(':signal:bell') || has(':signal:notification')) return { kind: 'notice', label: 'Aviso del terminal', detail: alert!.reason };
  if (session.status === 'released') return { kind: 'closed', label: 'Plaza liberada', detail: endCause(session.status) };
  if (has(':signal:ended')) return { kind: 'finished', label: 'Proceso cerrado', detail: endCause(session.status, session.detail) || endReason(session) };
  if (processClosed(session.status)) return { kind: 'closed', label: 'Proceso cerrado', detail: endCause(session.status, session.detail) || endReason(session) };
  if (has(':program:done')) return { kind: 'finished', label: 'Turno terminado', detail: alert!.reason };
  if (program === 'working') {
    const elapsed = changedAt === null ? '' : Math.max(0, Math.floor((now - changedAt) / 60000));
    const duration = elapsed === '' ? '' : elapsed < 1 ? '<1 min' : elapsed < 60 ? `${elapsed} min` : `${Math.floor(elapsed / 60)} h`;
    return { kind: 'working', label: 'Trabajando', detail: duration ? `Desde hace ${duration}` : 'Estado informado por el agente' };
  }
  if (program === 'idle' || program === 'done') return { kind: 'idle', label: 'En espera', detail: 'Sin trabajo declarado' };
  return unreported(session);
}

/** Duration of a closed turn, from the runner's monotonic `lastTurnMs`. */
export function turnDuration(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s`;
  return ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min` : `${Math.floor(ms / 3_600_000)} h ${Math.floor(ms % 3_600_000 / 60_000)} min`;
}
type AgentPending = Partial<Record<'needs' | 'finished' | 'bell' | 'notify' | 'ended' | 'permission', unknown>>;
export type AgentActivityInput = { state: Exclude<ProgramState, 'clear'> | null; changedAt: number | null; turnStartedAt: number | null; lastTurnMs: number | null; turnInterrupted: boolean; pending: AgentPending };

/**
 * Runner 1.4 E: the same priority as `sessionActivity`, from the runner record.
 * Working only with state=working; an unseen finish outranks a new turn.
 */
export function agentActivity(session: WorkspaceSession, alert: Attention | undefined, agent: AgentActivityInput | null, now = Date.now()): { kind: ActivityKind; label: string; detail: string } {
  const keys = alert?.keys ?? [];
  const has = (part: string) => keys.some(key => key.includes(part));
  const state = agent?.state ?? null, pending = agent?.pending ?? {};
  const since = (at: number | null) => { if (at === null) return ''; const m = Math.max(0, Math.floor((now - at) / 60000)); return m < 1 ? '<1 min' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h`; };
  const working = () => { const d = since(agent?.turnStartedAt ?? agent?.changedAt ?? null); return d ? `Desde hace ${d}` : 'Estado informado por el agente'; };
  if (state === 'blocked' || state === 'error' || pending.needs) return { kind: 'needs', label: state === 'error' ? 'Error del agente' : 'Solicita atención', detail: alert?.reason ?? programStateLabel(state ?? 'blocked') };
  if (pending.ended && exitFailure(session).failed) return { kind: 'needs', label: 'Proceso falló', detail: endReason(session) };
  if (has(':state:')) return { kind: 'needs', label: statusLabel(session.status), detail: alert!.reason };
  if (alert?.allRequestsSeen && !pending.permission) return { kind: 'needs', label: seenPending, detail: alert.reason };
  if (has(':permissions:')) return { kind: 'needs', label: 'Permiso pendiente', detail: alert!.reason };
  if (has(':unconfirmed')) return { kind: 'needs', label: 'Sin confirmar', detail: alert!.reason };
  // A failed end needs the person; a clean one is «terminó».
  if (pending.bell || pending.notify) return { kind: 'notice', label: 'Aviso del terminal', detail: alert?.reason ?? '' };
  if (pending.permission) return { kind: 'notice', label: 'Permiso sin ver', detail: alert?.reason ?? '' };
  if (session.status === 'released') return { kind: 'closed', label: 'Plaza liberada', detail: endCause(session.status) };
  if (pending.ended) return { kind: 'finished', label: 'Proceso cerrado', detail: endCause(session.status, session.detail) || endReason(session) };
  if (processClosed(session.status)) return { kind: 'closed', label: 'Proceso cerrado', detail: endCause(session.status, session.detail) || endReason(session) };
  if (pending.finished) return { kind: 'finished', label: 'Turno terminado', detail: state === 'working' ? `Trabaja de nuevo · ${working().toLowerCase()}` : alert?.reason ?? '' };
  if (state === 'working') return { kind: 'working', label: 'Trabajando', detail: working() };
  if (state === 'idle' || state === 'done') return { kind: 'idle', label: 'En espera',
    detail: agent?.lastTurnMs != null ? `Último turno: ${turnDuration(agent.lastTurnMs)}` : agent?.turnInterrupted ? 'Último turno cortado por un reinicio del runner' : 'Sin trabajo declarado' };
  return unreported(session);
}
