/**
 * «Reconstruir vista» (1.4.1): the frames of one native terminal generation as
 * the runner archived them, read-only: with `session_events` when the runner has
 * it, else by filtering `events`. The caller resets
 * the pane's xterm and feeds them through a fresh TerminalStreamCursor, then the
 * live ring; a missing frame there means the result is partial. Nothing here
 * writes to the PTY or asks the provider for anything.
 */
import { terminalFramesPayload, type TerminalFrame } from './terminal-stream';

type Event = { seq: number; sessionId: string; kind: string; data: string };
type Request = <T>(op: string, args: object) => Promise<T>;

export type ArchivedFrames = { frames: TerminalFrame[]; purged: boolean; trimmed: boolean };

const PAGE = 256;
/** Kept in memory while rebuilding; the runner's own per-session archive budget is smaller. */
export const REBUILD_OUTPUT_CHARS = 64 * 1024 * 1024;

/** Adds one archive event to `into` (frames of `generation` only, in order, without repeats). */
export function collectArchivedFrames(into: ArchivedFrames, event: Event, id: string, generation: string, transport?: string, cap = REBUILD_OUTPUT_CHARS, sizes = { chars: 0 }): void {
  if (event.sessionId !== id) return;
  if (event.kind === 'purged') { into.purged = true; return; }
  if (event.kind !== 'provider') return;
  let payload: ReturnType<typeof terminalFramesPayload>;
  try { payload = terminalFramesPayload(event.data, transport); } catch { into.purged = true; return; }
  if (!payload || payload.generation !== generation) return;
  let last = into.frames.at(-1)?.index ?? 0;
  for (const frame of payload.frames) {
    if (frame.index <= last) continue;
    into.frames.push(frame); last = frame.index;
    if (frame.kind === 'output') sizes.chars += frame.data.length;
  }
  while (sizes.chars > cap && into.frames.length > 1) {
    const dropped = into.frames.shift()!;
    if (dropped.kind === 'output') sizes.chars -= dropped.data.length;
    into.trimmed = true;
  }
}

/** Every archived frame of the session's generation up to `through` (the window's event cursor). */
export async function readArchivedFrames(request: Request, id: string, generation: string, through: number, transport?: string, stale = () => false, perSession = false): Promise<ArchivedFrames> {
  const result: ArchivedFrames = { frames: [], purged: false, trimmed: false };
  const sizes = { chars: 0 };
  let after = 0;
  while (after < through) {
    const page = await request<{ events: Event[] }>(perSession ? 'session_events' : 'events', perSession ? { id, after, limit: PAGE } : { after, limit: PAGE });
    if (stale()) throw new Error('La conexión cambió durante la reconstrucción.');
    if (!page.events.length) break;
    for (const event of page.events) {
      if (event.seq <= after) continue;
      if (event.seq > through) { after = through; break; }
      collectArchivedFrames(result, event, id, generation, transport, REBUILD_OUTPUT_CHARS, sizes);
      after = event.seq;
    }
  }
  return result;
}
