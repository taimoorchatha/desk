import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INPUT_DELAY_SERIES } from "../../src/http/metrics.ts";
import { lastHour } from "../../src/pool/hour.ts";
import { LOOP_SERIES } from "../../src/pool/loop-monitor.ts";
import type { Sample } from "../../src/pool/sampler.ts";
import { openMetrics } from "../../src/store/metrics.ts";

const GB = 1024 ** 3;
const MINUTE = 60_000;
const NOW = 100 * 60 * MINUTE;
const memory = { totalBytes: 10 * GB, availableBytes: 5 * GB, swapTotalBytes: 0, swapUsedBytes: 0 };
// 2 s samples; `machine` and `desk` are cores busy of 4
const sample = (at: number, machine: number, desk: number): Sample => ({ at, logicalCores: 4, cpu: { machine, desk, commands: 0, others: 0 }, memory, onBattery: false, disk: [] });

test("samples become one point per minute, each the minute's mean", () => {
  const history = [sample(NOW - 2 * MINUTE, 1, 0.4), sample(NOW - 2 * MINUTE + 2000, 3, 0.8), sample(NOW - MINUTE, 2, 0.4)];
  const hour = lastHour(history, undefined, NOW);
  expect(hour.cpuPercent).toEqual([{ at: NOW - 2 * MINUTE, value: 50 }, { at: NOW - MINUTE, value: 50 }]);
  expect(hour.deskPercent).toEqual([{ at: NOW - 2 * MINUTE, value: 15 }, { at: NOW - MINUTE, value: 10 }]);
  expect(hour.memoryPercent.map((point) => point.value)).toEqual([50, 50]);
  expect(hour.loopP99Ms).toEqual([]);
});

test("the slow-loop and slow-page numbers come from metrics.db's last hour, and carry the meter's budgets", () => {
  const metrics = openMetrics(join(mkdtempSync(join(tmpdir(), "desk-hour-")), "metrics.db"), () => NOW);
  const rollup = (p95: number, p99: number) => ({ p50: 1, p95, p99, max: p99, count: 10 });
  metrics.record(LOOP_SERIES, rollup(5, 20), NOW - 10 * MINUTE);
  metrics.record(LOOP_SERIES, rollup(5, 90), NOW - 2 * MINUTE);
  metrics.record(LOOP_SERIES, rollup(5, 999), NOW - 70 * MINUTE);
  metrics.record(INPUT_DELAY_SERIES, rollup(40, 80), NOW - 3 * MINUTE);
  const hour = lastHour([], metrics, NOW);
  expect(hour.loopP99Ms.map((point) => point.value)).toEqual([20, 90]);
  expect(hour.inputDelayP95Ms).toEqual([{ at: NOW - 3 * MINUTE, value: 40 }]);
  expect(hour.budgets).toEqual({ loopP99Ms: 50, inputDelayP95Ms: 33 });
});
