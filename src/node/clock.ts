// Hybrid logical clock: wall-clock milliseconds plus a counter that breaks ties
// and carries on when the wall clock stalls or goes backwards, so every tick
// sorts after the one before it.
const MAX_COUNTER = 999_999;

export function createClock(now: () => number = Date.now): { tick(): string } {
  let lastMs = 0;
  let counter = 0;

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
