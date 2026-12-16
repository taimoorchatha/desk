// Hybrid logical clock: wall-clock milliseconds plus a counter that breaks ties
// and carries on when the wall clock stalls or goes backwards, so every tick
// sorts after the one before it.
const MAX_COUNTER = 999_999;

// `after` is the newest stamp already stored; every tick sorts after it, even
// if the wall clock was set back while desk was stopped.
export function createClock(now: () => number = Date.now, after?: string): { tick(): string } {
  let lastMs = after ? Number(after.slice(0, 13)) : 0;
  let counter = after ? Number(after.slice(14)) : 0;

  function tick(): string {
    const wallMs = now();
    if (wallMs > lastMs) {
      lastMs = wallMs;
      counter = 0;
    } else if (counter < MAX_COUNTER) {
      counter += 1;
    } else {
      // The counter has six digits; borrow a millisecond rather than overflow it.
      lastMs += 1;
      counter = 0;
    }
    return `${String(lastMs).padStart(13, "0")}-${String(counter).padStart(6, "0")}`;
  }

  return { tick };
}
