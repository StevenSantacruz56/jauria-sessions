/**
 * Idle backoff of the one poll loop. Visible: 150 ms for 2 s after the last
 * output, input or wake-up, then 500 ms, then 1 s after 10 s. Hidden or not
 * visible: 1 s, then 2 s after 10 s. Typing (12 ms) and fresh output (33 ms)
 * keep the fast cadence of the focused window.
 */
export const POLL_MS = { typing: 12, output: 33, visible: [150, 500, 1000], hidden: [1000, 2000] } as const;
const QUIET_STEP_MS = [2000, 10000] as const;
/** `status` cadence: attention and lifecycle seen through it may lag up to this. */
export const STATUS_MS = 3000;

/** One awaited poll loop; input can wake its idle timer, never start another poll. */
export class InteractivePoll {
  private activeUntil = 0;
  private outputUntil = 0;
  private lastActivity: number;
  private wake?: () => void;
  private wakeOnInput = false;
  private now: () => number;
  constructor(now = () => performance.now()) { this.now = now; this.lastActivity = now(); }
  activity() {
    this.activeUntil = this.now() + 1200;
    this.lastActivity = this.now();
    // Background input must not turn occluded windows into a fast poll loop.
    if (this.wakeOnInput) this.wake?.();
  }
  output() { this.outputUntil = this.now() + 100; this.lastActivity = this.now(); }
  /** More pages are waiting: poll again now, without resetting the idle backoff. */
  wakeUp() { this.wake?.(); }
  /** The window gained focus or became visible: poll now and restart the fast cadence. */
  resume() { this.lastActivity = this.now(); this.wake?.(); }
  isTyping(foreground: boolean) { return foreground && this.now() < this.activeUntil; }
  delay(foreground: boolean) {
    const quiet = this.now() - this.lastActivity;
    const steps = foreground ? POLL_MS.visible : POLL_MS.hidden;
    if (!foreground) return quiet < QUIET_STEP_MS[1] ? steps[0] : steps[1];
    if (this.isTyping(foreground)) return POLL_MS.typing;
    if (this.now() < this.outputUntil) return POLL_MS.output;
    return quiet < QUIET_STEP_MS[0] ? steps[0] : quiet < QUIET_STEP_MS[1] ? steps[1] : steps[2];
  }
  /** `dueIn`: ms until the next `status` read is due; the sleep never runs past it, so status keeps STATUS_MS. */
  wait(foreground: boolean, dueIn = Infinity): Promise<void> {
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        if (this.wake === finish) { this.wake = undefined; this.wakeOnInput = false; }
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, Math.min(this.delay(foreground) as number, dueIn)));
      // Focus, visibility and more pages always wake it; input only when visible.
      this.wake = finish;
      this.wakeOnInput = foreground;
    });
  }
}

/** What a `terminal_live` page proved about a closed session, for {@link closedDrainThrough}. */
export type LivePageEnd = { live: boolean; hasMore: boolean; lastFrame: number };
/**
 * The frame through which a closed session's ring has been read, or undefined
 * while it still must be polled. Only a page that the runner produced after
 * the session closed (`live` false in that same page), with nothing more to
 * page (`hasMore` false), applied up to its `lastFrame` and with no gap
 * recovery pending counts. `durableFrame` can lag `lastFrame`, so it proves
 * nothing about the ring; a closed status from `status` alone neither.
 */
export function closedDrainThrough(page: LivePageEnd, cursor: number, gapPending: boolean): number | undefined {
  if (page.live || page.hasMore || gapPending || cursor < page.lastFrame) return undefined;
  return page.lastFrame;
}
/** Skip `terminal_live` for a drained closed session until its view needs frames again (rebuild, gap, revival). */
export function drainedClosed(drainedThrough: number | undefined, cursor: number, live: boolean, gapPending: boolean): boolean {
  return drainedThrough !== undefined && !live && !gapPending && cursor >= drainedThrough;
}
