import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { poolFrame, startPool } from "../../src/pool/index.ts";
import type { Probe } from "../../src/pool/probe/index.ts";
import type { Sample } from "../../src/pool/sampler.ts";
import { createWatch } from "../../src/pool/watch.ts";
import { openMetrics } from "../../src/store/metrics.ts";
import type { ServerFrame } from "../../src/types.ts";

const GB = 1024 ** 3;
const memory = { totalBytes: 16 * GB, availableBytes: 4 * GB, swapTotalBytes: 0, swapUsedBytes: 0, pressure: "normal" as const };
const sample: Sample = { at: 1_000_000, logicalCores: 8, cpu: { machine: 4, desk: 0.5, commands: 1.5, others: 2 }, memory, heat: "nominal", onBattery: false, disk: [] };

function watchWith(...cores: [string, number][]) {
  let at = 0;
  const watch = createWatch({
    table: () => cores.map((_, i) => [10 + i, 1]),
    sessionOf: (pid) => pid,
    usage: (pid) => ({ cpuMs: cores[pid - 10]![1] * at, childCpuMs: 0, footprintBytes: 0 }),
    kill: () => {},
    memory: () => memory,
    budget: () => ({ cores: 2, memoryBytes: 4 * GB, capacityCores: 6, capacityBytes: 12 * GB }),
    now: () => at,
  });
  cores.forEach(([thread], i) => watch.track({ pid: 10 + i, thread, workspace: "/ws", stop: () => {} }));
  at = 2000;
  watch.sample();
  return watch;
}

test("the frame says desk's share, the machine's CPU, memory used, and each chat's cores to a tenth", () => {
  const frame = poolFrame(sample, [sample], watchWith(["chat-a", 1.2], ["chat-b", 0.01]));
  expect(frame).toEqual({
    type: "pool.state",
    strain: "calm",
    reason: "",
    deskPercent: 25, // (0.5 + 1.5) of 8 cores
    totalPercent: 50,
    memoryPercent: 75,
    commands: 2,
    cores: { "chat-a": 1.2 }, // chat-b used less than a tenth of a core
  });
});

test("the frame carries the strain, and takes the slow loop from metrics.db", () => {
  const metrics = openMetrics(join(mkdtempSync(join(tmpdir(), "desk-pool-")), "metrics.db"), () => sample.at);
  const watch = watchWith();
  expect(poolFrame(sample, [sample], watch, metrics).strain).toBe("calm");
  metrics.record("loop.delay", { p50: 5, p95: 30, p99: 120, max: 200, count: 100 });
  expect(poolFrame(sample, [sample], watch, metrics)).toMatchObject({ strain: "strained", reason: "desk is slow to answer" });
  // A reading from long ago says nothing about now
  metrics.prune();
  const later = { ...sample, at: sample.at + 10 * 60_000 };
  expect(poolFrame(later, [later], watch, metrics).strain).toBe("calm");
});

test("a frame is sent when the first sample is taken and again only when it changes", async () => {
  let busy = 1;
  const probe: Probe = { cores: () => ({ physical: 4, logical: 8 }), memory: () => memory, heat: () => "nominal", onBattery: () => false };
  // Each read of the counters is 2 s later, with `busy` cores working in it
  let at = 0;
  let busyMs = 0;
  let totalMs = 0;
  const readers = {
    now: () => (at += 2000),
    cpuTimes: () => ({ busy: (busyMs += busy * 2000), total: (totalMs += 8 * 2000) }),
    deskCpuMs: () => 0,
  };
  const bus = createBus();
  const frames: ServerFrame[] = [];
  bus.subscribe((frame) => frames.push(frame));
  const pool = startPool({ home: tmpdir(), bus, watch: watchWith(), sampler: { probe, readers, everyMs: 10 } });
  await Bun.sleep(80);
  expect(frames).toHaveLength(1);
  expect(pool.frame()).toEqual(frames[0] as ReturnType<typeof pool.frame>);
  busy = 4;
  await Bun.sleep(80);
  pool.stop();
  expect(frames).toHaveLength(2);
  expect(frames[1]).toMatchObject({ totalPercent: 50 });
});
