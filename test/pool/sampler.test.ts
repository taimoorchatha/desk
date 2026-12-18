import { expect, test } from "bun:test";
import type { Probe } from "../../src/pool/probe/index.ts";
import { tmpdir } from "node:os";
import { createSampler, freeDisk, RING_SIZE, SAMPLE_EVERY_MS, type Readers } from "../../src/pool/sampler.ts";

const memory = { totalBytes: 100, availableBytes: 50, swapTotalBytes: 0, swapUsedBytes: 0 };

// An 8-core machine whose clock, CPU counters and desk's own CPU time the test moves by hand.
function fakes() {
  const state = { at: 1_000_000, busy: 0, total: 0, deskMs: 0, battery: false, powerReads: 0 };
  const probe: Probe = {
    cores: () => ({ physical: 4, logical: 8 }),
    memory: () => memory,
    heat: () => "nominal",
    onBattery: () => {
      state.powerReads += 1;
      return state.battery;
    },
  };
  const readers: Readers = { now: () => state.at, cpuTimes: () => ({ busy: state.busy, total: state.total }), deskCpuMs: () => state.deskMs };
  // Over `ms` of wall time, `busyCores` cores' worth of the machine's 8 cores work.
  function pass(ms: number, busyCores: number, deskCores = 0) {
    state.at += ms;
    state.total += ms * 8;
    state.busy += ms * busyCores;
    state.deskMs += ms * deskCores;
  }
  return { state, probe, readers, pass };
}

test("cores busy are read from the counters' change since the last sample", () => {
  const { probe, readers, pass } = fakes();
  const sampler = createSampler({ probe, readers });
  pass(2000, 3);
  const sample = sampler.tick();
  expect(sample.cpu.machine).toBeCloseTo(3);
  expect(sample.logicalCores).toBe(8);
  pass(2000, 0.5);
  expect(sampler.tick().cpu.machine).toBeCloseTo(0.5);
});

test("desk's share and its commands' are taken out of what is left for the others", () => {
  const { probe, readers, pass } = fakes();
  const sampler = createSampler({ probe, readers, commandsCores: () => 2 });
  pass(2000, 5, 0.5);
  const { cpu } = sampler.tick();
  expect(cpu.desk).toBeCloseTo(0.5);
  expect(cpu.commands).toBe(2);
  expect(cpu.others).toBeCloseTo(2.5);
});

test("the others are never negative when the parts overshoot the whole", () => {
  const { probe, readers, pass } = fakes();
  const sampler = createSampler({ probe, readers, commandsCores: () => 4 });
  pass(2000, 1, 0.5);
  expect(sampler.tick().cpu.others).toBe(0);
});

test("power is read every 30 s, not every sample", () => {
  const { state, probe, readers, pass } = fakes();
  const sampler = createSampler({ probe, readers });
  expect(state.powerReads).toBe(1);
  for (let i = 0; i < 14; i++) {
    pass(SAMPLE_EVERY_MS, 1);
    sampler.tick();
  }
  expect(state.powerReads).toBe(1);
  state.battery = true;
  pass(SAMPLE_EVERY_MS, 1);
  const sample = sampler.tick();
  expect(state.powerReads).toBe(2);
  expect(sample.onBattery).toBe(true);
});

test("the ring holds the last hour, oldest first, and no more", () => {
  const { probe, readers, pass } = fakes();
  const sampler = createSampler({ probe, readers });
  for (let i = 0; i < RING_SIZE + 5; i++) {
    pass(SAMPLE_EVERY_MS, 1);
    sampler.tick();
  }
  const hour = sampler.history();
  expect(hour).toHaveLength(RING_SIZE);
  expect(hour[0]!.at).toBe(1_000_000 + 6 * SAMPLE_EVERY_MS);
  expect(hour.at(-1)).toBe(sampler.latest()!);
});

test("a started sampler samples on its own timer until stopped", async () => {
  const sampler = createSampler({ everyMs: 10 });
  sampler.start();
  await Bun.sleep(80);
  sampler.stop();
  const taken = sampler.history().length;
  expect(taken).toBeGreaterThan(2);
  expect(sampler.latest()!.cpu.machine).toBeGreaterThanOrEqual(0);
  await Bun.sleep(40);
  expect(sampler.history()).toHaveLength(taken);
});

test("free disk is read for each folder once, and a folder that is gone is left out", () => {
  const statfs = (path: string) => {
    if (path === "/gone") throw new Error("ENOENT");
    return { bavail: 10, bsize: 4096 };
  };
  expect(freeDisk(["/data", "/gone", "/data", "/ws"], statfs)).toEqual([
    { path: "/data", freeBytes: 40960 },
    { path: "/ws", freeBytes: 40960 },
  ]);
});

test("each sample carries the free disk of the folders asked for", () => {
  const { probe, readers, pass } = fakes();
  const sampler = createSampler({ probe, readers, diskPaths: () => [tmpdir()] });
  pass(2000, 1);
  const [disk] = sampler.tick().disk;
  expect(disk!.path).toBe(tmpdir());
  expect(disk!.freeBytes).toBeGreaterThan(0);
});

test("recent gives the newest samples, oldest first, before and after the ring wraps", () => {
  const { probe, readers, pass } = fakes();
  const seen: number[] = [];
  const sampler = createSampler({ probe, readers, onSample: (sample) => seen.push(sample.at) });
  expect(sampler.recent(3)).toEqual([]);
  for (let i = 0; i < 4; i++) {
    pass(SAMPLE_EVERY_MS, 1);
    sampler.tick();
  }
  expect(sampler.recent(3).map((s) => s.at)).toEqual(seen.slice(-3));
  for (let i = 0; i < RING_SIZE; i++) {
    pass(SAMPLE_EVERY_MS, 1);
    sampler.tick();
  }
  expect(sampler.recent(3).map((s) => s.at)).toEqual(seen.slice(-3));
  expect(sampler.recent(1)[0]).toBe(sampler.latest()!);
});
