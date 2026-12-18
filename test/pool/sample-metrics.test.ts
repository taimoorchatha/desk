import { expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { recordSamplerMetrics, recordSince } from "../../src/pool/sample-metrics.ts";
import type { Sample } from "../../src/pool/sampler.ts";
import { openMetrics } from "../../src/store/metrics.ts";

const GB = 1024 ** 3;
function sample(at: number, machine: number, over: Partial<Sample> = {}): Sample {
  const memory = { totalBytes: 16 * GB, availableBytes: 6 * GB, swapTotalBytes: 4 * GB, swapUsedBytes: 1 * GB };
  return { at, logicalCores: 8, cpu: { machine, desk: 0.1, commands: 0, others: 0 }, memory, heat: "moderate", onBattery: false, disk: [], ...over };
}
const open = () => openMetrics(join(mkdtempSync(join(tmpdir(), "desk-sm-")), "metrics.db"), () => 120_000);

test("a minute of samples becomes one rollup per series", () => {
  const metrics = open();
  recordSince(metrics, [sample(100_000, 1), sample(102_000, 3), sample(104_000, 2)], 0);
  const [cpu] = metrics.read("cpu.machine", 0);
  expect(cpu).toMatchObject({ p50: 2, max: 3, count: 3 });
  expect(metrics.read("mem.used_gb", 0)[0]!.max).toBeCloseTo(10);
  expect(metrics.read("swap.used_gb", 0)[0]!.max).toBeCloseTo(1);
  expect(metrics.read("heat", 0)[0]!.max).toBe(1);
  expect(metrics.read("power", 0)[0]!.max).toBe(0);
});

test("only samples after the last flush are counted, and a missing heat reading is left out", () => {
  const metrics = open();
  recordSince(metrics, [sample(100_000, 1), sample(110_000, 3, { heat: undefined })], 105_000);
  expect(metrics.read("cpu.machine", 0)[0]).toMatchObject({ count: 1, max: 3 });
  expect(metrics.read("heat", 0)).toEqual([]);
});

test("the timer flushes the sampler's history and stops", async () => {
  const metrics = open();
  const samples = [sample(Date.now() + 1000, 2)];
  const sampler = { history: () => samples } as never;
  const recorder = recordSamplerMetrics(sampler, metrics, 10);
  await Bun.sleep(50);
  recorder.stop();
  expect(metrics.read("cpu.machine", 0).length).toBeGreaterThanOrEqual(1);
});
