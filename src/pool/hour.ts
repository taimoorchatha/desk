// The last hour as one point a minute, for Activity's graphs (docs/spec/pool.md,
// "Activity"). CPU and memory come from the sampler's ring, which has the minute
// still going; the slow-loop and slow-page numbers come from metrics.db, which
// keeps a rollup a minute.
import { INPUT_DELAY_SERIES } from "../http/metrics.ts";
import type { Metrics } from "../store/metrics.ts";
import { LOOP_SERIES } from "./loop-monitor.ts";
import type { Sample } from "./sampler.ts";
import { cpuPercent, INPUT_DELAY_P95_LIMIT_MS, LOOP_P99_LIMIT_MS } from "./strain.ts";

export type Point = { at: number; value: number };
// budgets: the limits past which the meter says strained, drawn on their graphs
export type Hour = {
  cpuPercent: Point[];
  deskPercent: Point[];
  memoryPercent: Point[];
  loopP99Ms: Point[];
  inputDelayP95Ms: Point[];
  budgets: { loopP99Ms: number; inputDelayP95Ms: number };
};

const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;

// Each minute's mean, oldest first (the ring is in time order, so the Map is too)
function perMinute(samples: Sample[], read: (sample: Sample) => number): Point[] {
  const sums = new Map<number, { total: number; count: number }>();
  for (const sample of samples) {
    const minute = Math.floor(sample.at / MINUTE_MS) * MINUTE_MS;
    const sum = sums.get(minute) ?? { total: 0, count: 0 };
    sums.set(minute, { total: sum.total + read(sample), count: sum.count + 1 });
  }
  return [...sums].map(([at, { total, count }]) => ({ at, value: total / count }));
}

export function lastHour(history: Sample[], metrics: Metrics | undefined, now: number): Hour {
  const rollups = (series: string, field: "p99" | "p95") => (metrics?.read(series, now - HOUR_MS) ?? []).map((row) => ({ at: row.minute, value: row[field] }));
  return {
    cpuPercent: perMinute(history, cpuPercent),
    deskPercent: perMinute(history, (sample) => ((sample.cpu.desk + sample.cpu.commands) / sample.logicalCores) * 100),
    memoryPercent: perMinute(history, ({ memory }) => ((memory.totalBytes - memory.availableBytes) / memory.totalBytes) * 100),
    loopP99Ms: rollups(LOOP_SERIES, "p99"),
    inputDelayP95Ms: rollups(INPUT_DELAY_SERIES, "p95"),
    budgets: { loopP99Ms: LOOP_P99_LIMIT_MS, inputDelayP95Ms: INPUT_DELAY_P95_LIMIT_MS },
  };
}
