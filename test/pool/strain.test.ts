import { expect, test } from "bun:test";
import type { Memory } from "../../src/pool/probe/index.ts";
import type { Sample } from "../../src/pool/sampler.ts";
import { BUSY_SAMPLES, strainOf } from "../../src/pool/strain.ts";

const GB = 1024 ** 3;
const calm: Memory = { totalBytes: 16 * GB, availableBytes: 8 * GB, swapTotalBytes: 4 * GB, swapUsedBytes: GB, pressure: "normal" };
// An 8-core machine with `busy` cores working
const sample = (busy: number, over: Partial<Sample> = {}): Sample => ({ at: 0, logicalCores: 8, cpu: { machine: busy, desk: 0, commands: 0, others: busy }, memory: calm, onBattery: false, disk: [], heat: "nominal", ...over });
const minute = (one: Sample, count = 30) => Array.from({ length: count }, () => one);
const read = (recent: Sample[], more = {}) => strainOf({ recent, commandsRunning: 0, ...more });

test("an idle machine is calm and has no reason to give", () => {
  expect(read(minute(sample(0.5)))).toEqual({ strain: "calm", reason: "" });
  expect(read([])).toEqual({ strain: "calm", reason: "" });
});

test("CPU over 75% for 10 s is busy, but not for a shorter spell", () => {
  expect(read(minute(sample(7)))).toEqual({ strain: "busy", reason: "CPU is busy" });
  const justStarted = [...minute(sample(0.5), 30 - BUSY_SAMPLES + 1), ...minute(sample(7), BUSY_SAMPLES - 1)];
  expect(read(justStarted).strain).toBe("calm");
});

test("a warm machine, or commands on battery, is busy", () => {
  expect(read(minute(sample(1, { heat: "moderate" })))).toEqual({ strain: "busy", reason: "the machine is warm" });
  expect(read(minute(sample(1, { onBattery: true })), { commandsRunning: 1 }).reason).toBe("running commands on battery");
  expect(read(minute(sample(1, { onBattery: true }))).strain).toBe("calm");
});

test("memory pressure, a stall or swap growing 1 GB in a minute is strained", () => {
  expect(read(minute(sample(1, { memory: { ...calm, pressure: "warn" } })))).toEqual({ strain: "strained", reason: "memory nearly full" });
  expect(read(minute(sample(1, { memory: { ...calm, pressure: undefined, stallPercent: 15 } }))).strain).toBe("strained");
  const growing = [...minute(sample(1), 29), sample(1, { memory: { ...calm, swapUsedBytes: 2.5 * GB } })];
  expect(read(growing).reason).toBe("memory nearly full");
  const steady = minute(sample(1, { memory: { ...calm, swapUsedBytes: 3 * GB } }));
  expect(read(steady).strain).toBe("calm");
});

test("heat, a slow event loop or a slow page is strained, and memory is named before them", () => {
  expect(read(minute(sample(1, { heat: "heavy" }))).reason).toBe("the machine is hot");
  expect(read(minute(sample(1)), { loopP99Ms: 80 }).reason).toBe("desk is slow to answer");
  expect(read(minute(sample(1)), { inputDelayP95Ms: 40 }).reason).toBe("the page is slow to answer");
  expect(read(minute(sample(1)), { loopP99Ms: 50, inputDelayP95Ms: 33 }).strain).toBe("calm");
  const both = minute(sample(1, { heat: "heavy", memory: { ...calm, pressure: "critical" } }));
  expect(read(both).reason).toBe("memory nearly full");
});
