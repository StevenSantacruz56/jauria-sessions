import assert from 'node:assert/strict';
import { InteractivePoll, POLL_MS, STATUS_MS, closedDrainThrough, drainedClosed } from '../src/interactive-poll.ts';
let now = 0;
const poll = new InteractivePoll(() => now);
assert.equal(poll.delay(true), 150);
assert.equal(poll.isTyping(true), false);
const sleeping = poll.wait(true);
poll.activity();
await sleeping; // Input wakes the existing awaited sleep, not another poll.
assert.equal(poll.delay(true), 12);
assert.equal(poll.delay(false), 1000, 'a hidden window never polls faster than 1 s');
assert.equal(poll.isTyping(true), true);
assert.equal(poll.isTyping(false), false);
now = 1199;
assert.equal(poll.delay(true), 12);
poll.activity();
now = 1201;
assert.equal(poll.delay(true), 12);
now = 2400;
assert.equal(poll.delay(true), 150);
poll.output();
assert.equal(poll.delay(true), 33);
assert.equal(poll.delay(false), 1000);
now = 2501;
assert.equal(poll.delay(true), 150, 'periodic output does not hold the typing-speed loop');
poll.activity(); poll.output();
assert.equal(poll.delay(true), 12, 'output cannot shorten the typing window');
now = 3702;
await poll.wait(true); // Timed idle wait also clears its wake callback.
const backgroundPage = poll.wait(true);
poll.wakeUp();
await backgroundPage;
assert.equal(poll.isTyping(true), false, 'backfill wake does not pretend to be keyboard activity');
poll.activity();
console.log('PASS interactive polling: immediate wake, bounded activity window');

// Idle backoff: 150 -> 500 -> 1000 ms visible, 1 -> 2 s hidden.
{
  let t = 0;
  const p = new InteractivePoll(() => t);
  assert.deepEqual([p.delay(true), p.delay(false)], [150, 1000]);
  t = 1999; assert.equal(p.delay(true), 150);
  t = 2000; assert.equal(p.delay(true), 500, '2 s without output or input');
  t = 9999; assert.equal(p.delay(true), 500);
  t = 10000; assert.deepEqual([p.delay(true), p.delay(false)], [1000, 2000], '10 s quiet: 1 s visible, 2 s hidden');
  p.output(); t += 101;
  assert.deepEqual([p.delay(true), p.delay(false)], [150, 1000], 'output restarts the fast cadence');
  t += 20000; p.activity(); t += 1300;
  assert.equal(p.delay(true), 150, 'local input restarts it too');
  t += 20000; p.resume();
  assert.equal(p.delay(true), 150, 'focus or visible restarts it');
  t += 20000; p.wakeUp();
  assert.equal(p.delay(true), 1000, 'a more-pages wake does not count as activity');
  assert.ok(Math.max(...POLL_MS.visible) <= 1000 && Math.max(...POLL_MS.hidden) <= 2000 && STATUS_MS <= 3000, 'accepted latencies');
}

// Waking: input wakes only a visible wait; focus/visibility and more pages wake any.
{
  let t = 0;
  const p = new InteractivePoll(() => t);
  t = 50000;
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  (globalThis as any).setTimeout = (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length; };
  (globalThis as any).clearTimeout = () => {};
  try {
    let woke = false;
    const hidden = p.wait(false).then(() => { woke = true; });
    assert.equal(timers.at(-1)!.ms, 2000, 'hidden and quiet: 2 s');
    p.activity(); await Promise.resolve(); await Promise.resolve();
    assert.equal(woke, false, 'background input does not speed up a hidden window');
    p.resume(); await hidden;
    assert.equal(woke, true, 'becoming visible or focused wakes the hidden sleep');
    t += 20000;
    const visible = p.wait(true);
    assert.equal(timers.at(-1)!.ms, 1000);
    p.activity(); await visible; // Local input wakes a visible sleep.
    t += 20000;
    const more = p.wait(false);
    p.wakeUp(); await more; // Another page waiting wakes it in any state.
  } finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
  console.log('PASS interactive polling: idle backoff and wake sources');
}

// Closed-session drain: leave the poll only after the final ring page.
{
  // Status says closed before terminal_live brought the last frames: the page is still live.
  assert.equal(closedDrainThrough({ live: true, hasMore: false, lastFrame: 40 }, 40, false), undefined);
  // Several final pages: closed in the page, but hasMore until the last one.
  assert.equal(closedDrainThrough({ live: false, hasMore: true, lastFrame: 300 }, 64, false), undefined);
  assert.equal(closedDrainThrough({ live: false, hasMore: true, lastFrame: 300 }, 128, false), undefined);
  assert.equal(closedDrainThrough({ live: false, hasMore: false, lastFrame: 300 }, 300, false), 300);
  // Final page not applied through lastFrame, or a gap recovery still pending.
  assert.equal(closedDrainThrough({ live: false, hasMore: false, lastFrame: 300 }, 299, false), undefined);
  assert.equal(closedDrainThrough({ live: false, hasMore: false, lastFrame: 300 }, 300, true), undefined);
  // durableFrame is not an input: a ring ahead of the archive still drains on lastFrame only.
  assert.equal(drainedClosed(300, 300, false, false), true);
  assert.equal(drainedClosed(undefined, 300, false, false), false, 'never drained: keep polling');
  assert.equal(drainedClosed(300, 0, false, false), false, 'a rebuilt view resets its cursor: poll again');
  assert.equal(drainedClosed(300, 300, true, false), false, 'live again: poll');
  assert.equal(drainedClosed(300, 300, false, true), false, 'gap recovery: poll');
  console.log('PASS closed-session drain: final page, several pages, status before last frame, gaps');
}

// Simulated call rate at rest (no output, no input): events + terminal_live per
// ring still polled + status every STATUS_MS. 1.4.2: 150 ms and closed rings kept.
{
  const rate = (foreground: boolean, liveRings: number, closedRings: number, drained: boolean) => {
    let t = 0, statusAt = -Infinity, calls = 0, from = 0, counted = 0;
    const p = new InteractivePoll(() => t);
    const rings = liveRings + (drained ? 0 : closedRings);
    while (t < 70000) {
      if (t >= 10000 && !from) { from = t; counted = calls; }
      if (t - statusAt >= STATUS_MS) { calls++; statusAt = t; }
      calls += 1 + rings;
      t += 2 * (1 + rings) + p.delay(foreground); // ~2 ms per local RPC.
    }
    return (calls - counted) / ((t - from) / 1000);
  };
  const visible = rate(true, 3, 4, true), hidden = rate(false, 3, 4, true), undrained = rate(true, 3, 4, false);
  console.log(`calls/s at rest, 3 live + 4 closed sessions: visible ${visible.toFixed(2)}, hidden ${hidden.toFixed(2)}, closed not drained ${undrained.toFixed(2)}`);
  assert.ok(visible <= 5, `visible at rest ${visible}`);
  assert.ok(hidden <= 3, `hidden at rest ${hidden}`);
  assert.ok(rate(true, 1, 0, true) <= 3, 'one live session at rest');
  assert.ok(undrained > visible, 'draining closed rings is what keeps the rate flat as sessions end');
  console.log('PASS simulated call rate at rest within 3-5 calls/s');
}

// 1.4.3: the idle sleep never runs past the next `status` read, so attention seen
// through status lags at most STATUS_MS (not STATUS_MS plus a 1–2 s sleep).
{
  let t = 0; const p = new InteractivePoll(() => t);
  t = 60000; // Quiet for a minute: visible 1 s, hidden 2 s.
  assert.equal(p.delay(true), 1000); assert.equal(p.delay(false), 2000);
  for (const foreground of [true, false]) {
    const started = performance.now();
    await p.wait(foreground, 40);
    const slept = performance.now() - started;
    assert.ok(slept < 500, `${foreground ? 'visible' : 'hidden'} sleep capped at the status due time (${slept.toFixed(0)} ms)`);
  }
  const started = performance.now(); await p.wait(true, -5);
  assert.ok(performance.now() - started < 500, 'an overdue status wakes on the next task');
  console.log('PASS idle sleep never delays a due status read');
}
