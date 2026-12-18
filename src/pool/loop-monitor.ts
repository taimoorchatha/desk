// desk's own event-loop delay, kept as one rollup a minute. A 250 ms probe sees
// a stall only if it overlaps a tick, but any stall of 250 ms or more is caught,
// and it costs about 0.04% of a core; a 10 ms probe cost twice what an idle
// process does (pool.md, "Always-on metrics").
import { monitorEventLoopDelay } from "node:perf_hooks";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { openMetrics, type Metrics } from "../store/metrics.ts";

const NS_PER_MS = 1_000_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const LOOP_SERIES = "loop.delay";

// Reads and resets the histogram each minute; prunes old rows hourly. The
// timers don't keep the process alive.
export function startLoopMonitor(metrics: Metrics, flushMs: number = MINUTE_MS): { stop(): void } {
  const histogram = monitorEventLoopDelay({ resolution: 250 });
  histogram.enable();

  const flush = () => {
    if (histogram.count > 0) {
      metrics.record(LOOP_SERIES, {
        p50: histogram.percentile(50) / NS_PER_MS,
        p95: histogram.percentile(95) / NS_PER_MS,
        p99: histogram.percentile(99) / NS_PER_MS,
        max: histogram.max / NS_PER_MS,
        count: histogram.count,
      });
    }
    histogram.reset();
  };

  metrics.prune();
  const flushTimer = setInterval(flush, flushMs);
  const pruneTimer = setInterval(() => metrics.prune(), HOUR_MS);
  flushTimer.unref();
  pruneTimer.unref();

  return {
    stop() {
      clearInterval(flushTimer);
      clearInterval(pruneTimer);
      histogram.disable();
    },
  };
}

// What desk's start-up calls: the store in the data folder, and the monitor on it.
// A metrics.db desk can't open is deleted and made new: it holds only numbers
// that can be thrown away, and desk must still start without it.
export function startMetrics(home: string): { metrics: Metrics; stop(): void } {
  const path = join(home, "metrics.db");
  let metrics: Metrics;
  try {
    metrics = openMetrics(path);
  } catch (err) {
    console.warn(`desk: metrics.db could not be opened (${(err as Error).message}); starting it over`);
    for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true });
    metrics = openMetrics(path);
  }
  const monitor = startLoopMonitor(metrics);
  return {
    metrics,
    stop() {
      monitor.stop();
      metrics.close();
    },
  };
}
