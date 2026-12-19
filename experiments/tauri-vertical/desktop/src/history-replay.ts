/**
 * Reading the saved history of one session (1.4.3): pure rules shared by main.ts
 * `loadSessionHistory` and its tests. No DOM, no requests.
 */

/** `session_events` pages: the bridge and the runner accept at most 256 rows (and the store 256 KiB) per page. */
export const historyPageLimit = 256;
/** `session_tail_start`: how much saved output a closed session replays first (above what xterm keeps with 8000 lines; the runner accepts 256 KiB to 16 MiB). */
export const historyTailBytes = 4 * 1024 * 1024;
/** The cover offers «Mostrar ahora» once the read takes longer than this. */
export const historyCoverPatienceMs = 3000;

export type ArchivePageShape = { events: unknown[]; hasMore: boolean };
/**
 * A page the window can use. `{events: [], hasMore: true}` is invalid: the cursor would not move and the
 * read would ask for the same page again without a pause (residual B3a). An invalid page is never retried.
 */
export function validArchivePage(page: unknown): page is ArchivePageShape {
  const value = page as Partial<ArchivePageShape> | null | undefined;
  return !!value && Array.isArray(value.events) && typeof value.hasMore === 'boolean' && !(value.hasMore && value.events.length === 0);
}

/**
 * Bridge failures that may pass on their own (residual B3b): the runner did not answer in time (a busy store),
 * was not reachable for a moment, or the request could not be written. Anything the runner itself answered
 * (`Unknown session`, an argument it rejects) fails at once.
 */
const transientBridgeErrors = ['Runner no respondió a tiempo', 'Runner no disponible', 'No se pudo enviar al runner'];
export function transientHistoryError(text: string): boolean {
  return transientBridgeErrors.some(prefix => text.startsWith(prefix));
}

/** `session_tail_start` answer (runner sessionTailVersion 1). `after` is a `session_events` cursor. */
export type TailStart = { after: number; skippedFrames: number; skippedBytes: number; totalBytes: number };
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
/** The answer, or null when any field is missing or not a non-negative integer (the window then reads everything). */
export function parseTailStart(value: unknown): TailStart | null {
  const v = value as Partial<TailStart> | null | undefined;
  if (!v || !count(v.after) || !count(v.skippedFrames) || !count(v.skippedBytes) || !count(v.totalBytes) || v.skippedBytes > v.totalBytes) return null;
  return { after: v.after, skippedFrames: v.skippedFrames, skippedBytes: v.skippedBytes, totalBytes: v.totalBytes };
}
/** Whether the tail leaves anything out (else the full read is the same and no line is printed). */
export function tailOmits(tail: TailStart | null): tail is TailStart {
  return !!tail && tail.after > 0 && (tail.skippedFrames > 0 || tail.skippedBytes > 0);
}

/** «4,5 MiB», «< 0,1 MiB». */
export function mebibytes(bytes: number): string {
  const value = bytes / (1024 * 1024);
  return value > 0 && value < 0.1 ? '< 0,1 MiB' : `${value.toLocaleString('es', { maximumFractionDigits: 1 })} MiB`;
}
export const loadAllLabel = 'Cargar todo';
/** The first line of a tail replay; «Cargar todo» is a link in the terminal and an action of the view. */
export function omittedLine(skippedBytes: number): string {
  return `\x1b[2m[Salida anterior omitida: ${mebibytes(skippedBytes)} · ${loadAllLabel}]\x1b[0m\r\n`;
}
/** Where «Cargar todo» sits in a terminal row of the omitted line (0-based column), or -1. */
export function loadAllColumn(row: string): number {
  return row.startsWith('[Salida anterior omitida:') ? row.indexOf(`${loadAllLabel}]`) : -1;
}

/** «Cargando historial… N %»: saved bytes read of the session (or, without session_tail_start, the archive's global sequence), never 100 before the read ends. */
export function historyProgress(start: number, current: number, end: number): number {
  if (!(end > start)) return 0;
  return Math.max(0, Math.min(99, Math.floor((current - start) / (end - start) * 100)));
}

/** Only rendered text, newest rows first at the source. Never scan the entire scrollback. */
export function historyExcerpt(rows: Iterable<string>): string {
  let tail = '', scanned = 0;
  scan: for (const row of rows) {
    for (const part of row.slice(-1200).split(/\r\n|[\r\n\u2028\u2029]/).reverse()) {
      const line = part.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '').trimEnd();
      if (line || tail) tail = line + (tail ? '\n' + tail : '');
      if (++scanned >= 256 || tail.length >= 1200 || tail.split('\n').length >= 12) break scan;
    }
  }
  return tail.slice(-1200).replace(/^[\uDC00-\uDFFF]/, '');
}

export type ArchiveCursor = {
  state: 'idle' | 'loading' | 'done';
  seq: number;
  missed: boolean;
  pendingThrough?: number;
};
/** Global cursor (sessionEventsVersion 1): whether a new row goes to its view now. */
export function globalEventApplies(archive: ArchiveCursor | undefined, event: { seq: number; kind: string }) {
  if (!archive) return true;
  if (archive.state === 'done') { if (event.seq <= archive.seq) return false; archive.seq = event.seq; return true; }
  // Remember how far the transcript must reach, without consuming the row.
  if (event.kind === 'provider' || event.kind === 'userPrompt') archive.pendingThrough = event.seq;
  // A read in progress picks this row up on its next page; until then nothing newer reaches the view.
  if (archive.state === 'loading') { if (event.seq > archive.seq) archive.missed = true; return false; }
  // Not read yet: lifecycle and geometry only; output waits for its own history.
  return event.kind === 'state' || event.kind === 'resize';
}
