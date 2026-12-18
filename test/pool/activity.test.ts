import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildActivity } from "../../src/pool/activity.ts";
import { runningPool, startPool } from "../../src/pool/index.ts";
import type { Sample } from "../../src/pool/sampler.ts";
import { createBus } from "../../src/bus.ts";
import { createWatch } from "../../src/pool/watch.ts";
import { migrate } from "../../src/store/db.ts";
import { createClock } from "../../src/node/clock.ts";
import { appendEvent, coreMigrations } from "../../src/store/events.ts";

const GB = 1024 ** 3;
const memory = { totalBytes: 16 * GB, availableBytes: 4 * GB, swapTotalBytes: 0, swapUsedBytes: GB, pressure: "normal" as const };
const sample: Sample = { at: 1, logicalCores: 8, cpu: { machine: 4, desk: 0.5, commands: 1.5, others: 2 }, memory, heat: "nominal", onBattery: true, disk: [{ path: "/home", freeBytes: 50 * GB }] };

function db() {
  const database = new Database(":memory:", { strict: true });
  migrate(database, coreMigrations);
  return database;
}

test("the machine's facts come from the newest sample, and none without one", () => {
  const watch = createWatch({ table: () => [], sessionOf: (pid) => pid, usage: () => undefined, kill() {}, memory: () => memory, budget: () => ({ cores: 2, memoryBytes: GB, capacityCores: 6, capacityBytes: 12 * GB }), now: () => 0 });
  const cores = { physical: 8, logical: 8, performance: 4, efficiency: 4 };
  expect(buildActivity({ db: db(), cores, watch, now: 1 }).machine).toBeNull();
  const { machine } = buildActivity({ db: db(), sample, cores, watch, now: 1 });
  expect(machine).toMatchObject({ logicalCores: 8, performanceCores: 4, efficiencyCores: 4, memoryUsedBytes: 12 * GB, memoryTotalBytes: 16 * GB, swapUsedBytes: GB, onBattery: true, heat: "nominal" });
  expect(machine?.freeDisk).toEqual([{ path: "/home", freeBytes: 50 * GB }]);
});

test("each chat's commands show their cores and the memory they hold", () => {
  let at = 0;
  const watch = createWatch({
    table: () => [[10, 1]],
    sessionOf: (pid) => pid,
    usage: () => ({ cpuMs: at * 1.5, childCpuMs: 0, footprintBytes: 3 * GB }),
    kill() {},
    memory: () => memory,
    budget: () => ({ cores: 2, memoryBytes: 8 * GB, capacityCores: 6, capacityBytes: 12 * GB }),
    now: () => at,
  });
  watch.track({ pid: 10, thread: "t1", workspace: "/ws", stop() {} });
  at = 2000;
  watch.sample();
  const { commands } = buildActivity({ db: db(), cores: { physical: 8, logical: 8 }, watch, now: 1 });
  expect(commands).toEqual({ t1: { cores: 1.5, memoryBytes: 3 * GB } });
});

test("the running pool is findable while it runs, and not after it stops", () => {
  const pool = startPool({ home: "/tmp", bus: createBus() });
  expect(runningPool()).toBe(pool);
  expect(pool.latest()).toBeDefined();
  pool.stop();
  expect(runningPool()).toBeUndefined();
});

test("a reply with a prompt over the model's long-context line costs its long rates", () => {
  const database = db();
  const now = Date.now();
  const usage = { input: 1_000, output: 1_000, cacheRead: 149_000, cacheWrite: 0 };
  const data = { executionId: "e", model: "claude-haiku-5-5", content: [], stopReason: "end_turn", usage };
  appendEvent(database, "node-a", createClock(() => now), { thread: "t1", type: "msg.assistant", data });
  const watch = createWatch({ table: () => [], sessionOf: (pid) => pid, usage: () => undefined, kill() {}, memory: () => memory, budget: () => ({ cores: 2, memoryBytes: GB, capacityCores: 6, capacityBytes: 12 * GB }), now: () => 0 });
  const [row] = buildActivity({ db: database, cores: { physical: 8, logical: 8 }, watch, now }).usage;
  // Haiku 5.5 over 100k tokens: $0.50 input, $0.05 cache read, $2.50 output per million
  expect(row!.month.costUsd).toBeCloseTo(0.01045, 6);
});
