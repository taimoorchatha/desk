import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLoopMonitor, startMetrics, LOOP_SERIES } from "../../src/pool/loop-monitor.ts";
import { KEEP_MS, openMetrics, summarize } from "../../src/store/metrics.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "desk-metrics-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("summarize gives nearest-rank percentiles, and nothing for no samples", () => {
  const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
  expect(summarize(hundred.reverse())).toEqual({ p50: 50, p95: 95, p99: 99, max: 100, count: 100 });
  expect(summarize([7])).toEqual({ p50: 7, p95: 7, p99: 7, max: 7, count: 1 });
  expect(summarize([])).toBeNull();
});

test("a minute and series keep one row; a second summary merges into the first", () => {
  const metrics = openMetrics(join(dir, "metrics.db"), () => 0);
  const minute = 10 * 60_000;
  metrics.recordSamples("page.input_delay", [900, 850, 700], minute + 5_000);
  metrics.recordSamples("page.input_delay", [55], minute + 50_000);
  metrics.recordSamples("page.input_delay", [90], minute + 61_000);
  const rows = metrics.read("page.input_delay", 0);
  expect(rows.map((row) => [row.minute, row.max, row.p50, row.count])).toEqual([
    [minute, 900, 850, 4],
    [minute + 60_000, 90, 90, 1],
  ]);
});

test("rows older than 7 days are pruned, and newer ones stay", () => {
  let clock = 0;
  const metrics = openMetrics(join(dir, "metrics.db"), () => clock);
  metrics.recordSamples("s", [1], 0);
  metrics.recordSamples("s", [2], KEEP_MS);
  clock = KEEP_MS + 60_000;
  metrics.prune();
  expect(metrics.read("s", 0).map((row) => row.max)).toEqual([2]);
});

test("the monitor writes a minute's event-loop rollup, in milliseconds", async () => {
  const metrics = openMetrics(join(dir, "metrics.db"));
  const monitor = startLoopMonitor(metrics, 1000);
  await Bun.sleep(300);
  // Longer than the 250 ms probe, so it must overlap a tick.
  const stallEnds = performance.now() + 400;
  while (performance.now() < stallEnds);
  await Bun.sleep(500);
  monitor.stop();
  const [row] = metrics.read(LOOP_SERIES, 0);
  expect(row!.count).toBeGreaterThan(0);
  expect(row!.max).toBeGreaterThan(100);
  expect(row!.max).toBeLessThan(1000);
  expect(row!.p50).toBeLessThanOrEqual(row!.p99);
});

test("startMetrics starts over a metrics.db that is not a database", () => {
  writeFileSync(join(dir, "metrics.db"), "this is not sqlite, just junk text that is long enough to read as a header");
  const started = startMetrics(dir);
  started.metrics.recordSamples("page.long_task", [60]);
  expect(started.metrics.read("page.long_task", 0)).toHaveLength(1);
  started.stop();
});

test("startMetrics keeps metrics.db in the data folder, apart from desk.db", () => {
  const started = startMetrics(dir);
  started.stop();
  expect(existsSync(join(dir, "metrics.db"))).toBe(true);
  expect(existsSync(join(dir, "desk.db"))).toBe(false);
});
