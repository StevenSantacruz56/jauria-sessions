/**
 * Local history space (1.4.1): how full the runner's history budget is, when
 * to warn, and which ended sessions free the most when their saved output is
 * deleted. Pure: no DOM, no RPC. Every key of `status.retention` is optional
 * because a 1.3.x runner may not send all of them.
 */
import { HistoryQuotaWarnings, historyUsage } from './terminal-stream';
import { formatTelemetryBytes } from './telemetry';

export type HistoryRetention = {
  outputEncodedBytes?: number;
  maxOutputEncodedBytes?: number;
  eventRows?: number;
  outputRowLimit?: number;
  outputRejected?: boolean;
  atCapacity?: boolean;
  /** Effective «Borrar automáticamente…» setting (runner 1.4.1; false or absent before). */
  automaticPurge?: boolean;
  /** Last automatic pass of this runner generation that freed space (historyAutoPurgeVersion 1). */
  automaticPurgeLast?: { revision?: number; sessions?: number } | null;
};

/** One word for the row budget, the same everywhere in the interface. */
export const RECORDS = 'registros';

const count = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const limit = (value: unknown): number | null => { const n = count(value); return n !== null && n > 0 ? n : null; };
const integer = (value: number) => Math.round(value).toLocaleString('es');

export type HistoryFill = {
  /** 0–100, from the fuller of rows and bytes; null when neither pair is known. */
  percent: number | null;
  /** The runner already rejects output (or reports it is at capacity). */
  full: boolean;
  rows: { used: number; limit: number } | null;
  bytes: { used: number; limit: number } | null;
};

export function historyFill(retention?: HistoryRetention | null): HistoryFill | null {
  if (!retention || typeof retention !== 'object') return null;
  const rowsUsed = count(retention.eventRows), rowsLimit = limit(retention.outputRowLimit);
  const bytesUsed = count(retention.outputEncodedBytes), bytesLimit = limit(retention.maxOutputEncodedBytes);
  const rows = rowsUsed !== null && rowsLimit !== null ? { used: rowsUsed, limit: rowsLimit } : null;
  const bytes = bytesUsed !== null && bytesLimit !== null ? { used: bytesUsed, limit: bytesLimit } : null;
  // `atCapacity` alone is not it: the runner also sets it when the session-metadata reserve runs out
  // while output still fits.
  const full = retention.outputRejected === true || (!!rows && rows.used >= rows.limit) || (!!bytes && bytes.used >= bytes.limit);
  if (!rows && !bytes && !full) return null;
  const usage = historyUsage({ outputEncodedBytes: bytes?.used ?? 0, maxOutputEncodedBytes: bytes?.limit ?? 0, eventRows: rows?.used ?? 0, outputRowLimit: rows?.limit });
  return { percent: rows || bytes ? Math.min(100, Math.floor(usage * 100)) : null, full, rows, bytes };
}

/** «188.900 de 195.904 registros · 21,6 MiB de 128 MiB», only with the pairs the runner sent. */
export function historyAmounts(fill: HistoryFill): string {
  const parts: string[] = [];
  if (fill.rows) parts.push(`${integer(fill.rows.used)} de ${integer(fill.rows.limit)} ${RECORDS}`);
  if (fill.bytes) parts.push(`${formatTelemetryBytes(fill.bytes.used)} de ${formatTelemetryBytes(fill.bytes.limit)}`);
  return parts.join(' · ');
}

/** «Historial local: 96 % lleno (…)»; «lleno» once the runner rejects output. */
export function historyFillLine(retention?: HistoryRetention | null): string {
  const fill = historyFill(retention);
  if (!fill) return 'Historial local: sin datos de uso de este runner.';
  const amounts = historyAmounts(fill);
  const level = fill.full ? 'lleno' : fill.percent === null ? 'uso desconocido' : `${fill.percent} % lleno`;
  return `Historial local: ${level}${amounts ? ` (${amounts})` : ''}.`;
}

export const historyMeaning = 'Es el espacio que Jauría reserva en este Mac para guardar la salida de las sesiones. Se mide en registros (cada fragmento de salida guardado) y en tamaño, y cuenta el que esté más lleno. No es el disco ni tu cuota de Claude Code o Codex. Si se llena, las sesiones siguen funcionando pero su salida nueva no se guarda.';

export const historyFullNotice = 'El historial local está lleno. Tus sesiones siguen funcionando, pero su salida nueva no se guarda y puede perderse de la vista.';

export type HistoryAlert = 80 | 95 | 'full';

export function historyAlertText(alert: HistoryAlert, retention?: HistoryRetention | null): string {
  if (alert === 'full') return historyFullNotice;
  const fill = historyFill(retention);
  const amounts = fill ? historyAmounts(fill) : '';
  return `El historial local está al ${fill?.percent ?? alert} %${amounts ? ` (${amounts})` : ''}. Cuando se llene, la salida nueva de las sesiones dejará de guardarse. Puedes liberar espacio borrando la salida guardada de sesiones terminadas.`;
}

/**
 * One alert per threshold: 80 %, 95 % (with the hysteresis of HistoryQuotaWarnings)
 * and «full» when the runner starts rejecting output. Lives for the whole window,
 * across reconnects, so a purge-and-reconnect does not repeat what was said; the
 * first sample after the window opens does alert (a profile that opens full).
 */
export class HistorySpaceAlerts {
  private readonly levels = new HistoryQuotaWarnings();
  private warnedFull = false;
  sample(retention?: HistoryRetention | null): HistoryAlert | null {
    const fill = historyFill(retention);
    if (!fill) return null;
    const level = fill.percent === null ? null : this.levels.sample(fill.percent / 100);
    if (fill.full) {
      if (this.warnedFull) return null;
      this.warnedFull = true;
      return 'full';
    }
    this.warnedFull = false;
    return level;
  }
}

/** A threshold notice still on screen after the history went back below it (a purge, automatic or not). */
export function staleHistoryAlert(text: string | null | undefined, retention?: HistoryRetention | null): boolean {
  const fill = historyFill(retention);
  if (!text || !fill) return false;
  // Also when it follows «Se liberó…» in the same notice.
  if (text.endsWith(historyFullNotice)) return !fill.full;
  return text.includes('El historial local está al ') && !fill.full && fill.percent !== null && fill.percent < 80;
}

/** The «Se liberó…» part of a notice that combined it with a threshold, or null. */
export function freedPart(text: string | null | undefined): string | null {
  if (!text?.startsWith('Se liberó la salida guardada de ')) return null;
  const end = text.indexOf(' El historial local está ');
  return end > 0 ? text.slice(0, end) : null;
}

/** «Se liberó la salida guardada de N sesiones terminadas» (1 → «de 1 sesión terminada»). */
export function autoPurgeText(sessions: number): string {
  return sessions === 1
    ? 'Se liberó la salida guardada de 1 sesión terminada para hacer sitio en el historial local. Se conservan su estado y sus archivos.'
    : `Se liberó la salida guardada de ${integer(sessions)} sesiones terminadas para hacer sitio en el historial local. Se conservan su estado y sus archivos.`;
}

/**
 * The runner's automatic purge summary (`retention.automaticPurgeLast`) is announced
 * once per runner generation and revision: across polls, reconnects and window
 * reloads (when the optional storage works). A new runner generation starts over.
 */
export class AutoPurgeNotices {
  private seen = new Set<string>();
  constructor(private readonly storage?: { get: () => string | null; set: (value: string) => void }) {
    try { const saved = storage?.get(); if (saved) this.seen.add(saved); } catch { /* optional */ }
  }
  sample(generation: string | null | undefined, retention?: HistoryRetention | null): string | null {
    const last = retention?.automaticPurgeLast;
    const revision = last?.revision, sessions = last?.sessions;
    if (!generation || typeof revision !== 'number' || typeof sessions !== 'number' || sessions < 1) return null;
    const key = `${generation}:${revision}`;
    if (this.seen.has(key)) return null;
    this.seen.add(key);
    try { this.storage?.set(key); } catch { /* optional */ }
    return autoPurgeText(sessions);
  }
}

/** What deleting a session's saved output frees, as counted from its events. */
export type SessionUsage = { rows: number; bytes: number };

/** Purge removes `output` and `provider` events: one record each, their data length in bytes. */
export function tallyEvents(events: { sessionId: string; kind: string; data: string }[], into: Map<string, SessionUsage>): void {
  for (const event of events) {
    if (event.kind !== 'output' && event.kind !== 'provider') continue;
    const current = into.get(event.sessionId) ?? { rows: 0, bytes: 0 };
    current.rows += 1;
    current.bytes += typeof event.data === 'string' ? event.data.length : 0;
    into.set(event.sessionId, current);
  }
}

export type FreeSpaceCandidate = { id: string; title: string; kind: string; status: string; usage: SessionUsage | null };

/** Share of the budget a session frees: the larger of its rows and bytes shares. */
export function usageShare(usage: SessionUsage | null, retention?: HistoryRetention | null): number {
  if (!usage) return -1;
  const rows = limit(retention?.outputRowLimit), bytes = limit(retention?.maxOutputEncodedBytes);
  return Math.max(rows ? usage.rows / rows : 0, bytes ? usage.bytes / bytes : 0, 0);
}

/** Largest first; sessions not counted yet go last, in the order given (most recent first). */
export function orderFreeSpace(candidates: FreeSpaceCandidate[], retention?: HistoryRetention | null): FreeSpaceCandidate[] {
  return candidates.map((candidate, index) => ({ candidate, index })).sort((a, b) => {
    const known = Number(!!b.candidate.usage) - Number(!!a.candidate.usage);
    if (known) return known;
    const share = usageShare(b.candidate.usage, retention) - usageShare(a.candidate.usage, retention);
    if (share) return share;
    const rows = (b.candidate.usage?.rows ?? 0) - (a.candidate.usage?.rows ?? 0);
    if (rows) return rows;
    const bytes = (b.candidate.usage?.bytes ?? 0) - (a.candidate.usage?.bytes ?? 0);
    return bytes || a.index - b.index;
  }).map(entry => entry.candidate);
}

export function usageLabel(usage: SessionUsage | null): string {
  if (!usage) return 'Calculando…';
  if (!usage.rows) return 'Sin salida guardada';
  const size = usage.bytes > 0 && usage.bytes < 0.05 * 1024 ** 2 ? '< 0,1 MiB' : formatTelemetryBytes(usage.bytes);
  return `Libera ${integer(usage.rows)} ${usage.rows === 1 ? 'registro' : RECORDS} · ${size}`;
}
