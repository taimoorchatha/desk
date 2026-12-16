// Event delay: a timer due every few ms records how late each tick runs. A
// tick runs late only when something held the event loop, so the longest
// delay is the longest stall any other chat's frame had to wait behind.
export type Summary = { n: number; p50: number; p99: number; max: number };

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))]!;
}

export function summarize(values: number[]): Summary {
  const sorted = [...values].sort((a, b) => a - b);
  return { n: values.length, p50: percentile(sorted, 50), p99: percentile(sorted, 99), max: sorted.at(-1) ?? 0 };
}

export function startProbe(periodMs = 2) {
  const delays: number[] = [];
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    delays.push(Math.max(0, now - last - periodMs));
    last = now;
  }, periodMs);
  return {
    summary: () => summarize(delays),
    reset() {
      delays.length = 0;
      last = performance.now();
    },
    stop: () => clearInterval(timer),
  };
}
