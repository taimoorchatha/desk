// The sampler's numbers, kept as one rollup a minute in metrics.db so a
// stretch of strain can be looked at afterwards (pool.md, "Always-on metrics").
import type { Metrics } from "../store/metrics.ts";
import type { Heat } from "./probe/index.ts";
import type { Sample, Sampler } from "./sampler.ts";

const MINUTE_MS = 60_000;
const GIGABYTE = 1024 ** 3;
const HEAT_LEVELS: Heat[] = ["nominal", "moderate", "heavy", "trapping", "sleeping"];

// A series is a name and how to read one number out of a sample; undefined leaves the sample out.
const SERIES: Record<string, (sample: Sample) => number | undefined> = {
  "cpu.machine": (s) => s.cpu.machine,
  "cpu.desk": (s) => s.cpu.desk,
  "cpu.commands": (s) => s.cpu.commands,
  "mem.used_gb": (s) => (s.memory.totalBytes - s.memory.availableBytes) / GIGABYTE,
  "swap.used_gb": (s) => s.memory.swapUsedBytes / GIGABYTE,
  // The index into the five levels, 0 nominal
  heat: (s) => (s.heat === undefined ? undefined : HEAT_LEVELS.indexOf(s.heat)),
  power: (s) => (s.onBattery ? 1 : 0),
};

export function recordSince(metrics: Metrics, samples: Sample[], sinceMs: number): void {
  const fresh = samples.filter((sample) => sample.at > sinceMs);
  for (const [series, read] of Object.entries(SERIES)) {
    const values = fresh.map(read).filter((value): value is number => value !== undefined);
    metrics.recordSamples(series, values);
  }
}

export function recordSamplerMetrics(sampler: Sampler, metrics: Metrics, everyMs: number = MINUTE_MS): { stop(): void } {
  let lastFlush = Date.now();
  const timer = setInterval(() => {
    recordSince(metrics, sampler.history(), lastFlush);
    lastFlush = Date.now();
  }, everyMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
