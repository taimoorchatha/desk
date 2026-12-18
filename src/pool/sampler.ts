// The machine, sampled every 2 s from the probe and the OS's CPU counters,
// with the last hour kept in memory (docs/spec/pool.md, "Machine facts").
// Nothing here spawns a process or touches the disk but statfs, and the
// timer doesn't keep desk alive.
import { statfsSync } from "node:fs";
import { cpus } from "node:os";
import { probe as systemProbe, type Heat, type Memory, type Probe } from "./probe/index.ts";

export const SAMPLE_EVERY_MS = 2000;
// Power barely changes and its read is the dearest (0.32 ms), so it is read less often.
const POWER_EVERY_MS = 30_000;
const HOUR_MS = 3_600_000;
export const RING_SIZE = HOUR_MS / SAMPLE_EVERY_MS;

// Cores busy now: how many full cores' worth of work each part of the machine did since the last sample.
export type CpuNow = { machine: number; desk: number; commands: number; others: number };
export type Sample = { at: number; logicalCores: number; cpu: CpuNow; memory: Memory; heat?: Heat; onBattery: boolean; disk: FreeDisk[] };
export type FreeDisk = { path: string; freeBytes: number };

// The OS counters a sample is built from, which tests replace with numbers they choose.
export type Readers = {
  now(): number;
  // Milliseconds each core spent busy and in all, summed over the cores
  cpuTimes(): { busy: number; total: number };
  // Milliseconds of CPU desk's own process has used so far
  deskCpuMs(): number;
};

export type SamplerDeps = {
  probe?: Probe;
  readers?: Readers;
  // Cores the owner's commands used since the last sample, from the watch
  commandsCores?: () => number;
  // The folders whose free space is read: desk's data folder, and the workspaces of running chats
  diskPaths?: () => string[];
  onSample?: (sample: Sample) => void;
  everyMs?: number; // tests only
};

const systemReaders: Readers = {
  now: Date.now,
  cpuTimes() {
    let busy = 0;
    let total = 0;
    for (const { times } of cpus()) {
      const busyHere = times.user + times.nice + times.sys + times.irq;
      busy += busyHere;
      total += busyHere + times.idle;
    }
    return { busy, total };
  },
  deskCpuMs() {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1000;
  },
};

// A folder that has gone, or that statfs can't read, is left out rather than reported as full.
export function freeDisk(paths: string[], statfs: (path: string) => { bavail: number; bsize: number } = statfsSync): FreeDisk[] {
  return [...new Set(paths)].flatMap((path) => {
    try {
      const { bavail, bsize } = statfs(path);
      return [{ path, freeBytes: bavail * bsize }];
    } catch {
      return [];
    }
  });
}

// A fixed-size ring: the oldest sample is overwritten, so the hour costs a fixed amount of memory.
function createRing<T>(size: number) {
  const items: T[] = [];
  let next = 0;
  return {
    push(item: T) {
      items[next] = item;
      next = (next + 1) % size;
    },
    // The newest `count`, oldest first
    last(count: number): T[] {
      const n = Math.min(count, items.length);
      return Array.from({ length: n }, (_, i) => items[(next - n + i + items.length) % items.length]!);
    },
    // Oldest first
    toArray: (): T[] => (items.length < size ? [...items] : [...items.slice(next), ...items.slice(0, next)]),
  };
}

export function createSampler(deps: SamplerDeps = {}) {
  const probe = deps.probe ?? systemProbe;
  const readers = deps.readers ?? systemReaders;
  const commandsCores = deps.commandsCores ?? (() => 0);
  const diskPaths = deps.diskPaths ?? (() => []);
  const logicalCores = probe.cores().logical;
  const ring = createRing<Sample>(RING_SIZE);
  let timer: ReturnType<typeof setInterval> | undefined;
  let latest: Sample | undefined;

  let before = { at: readers.now(), cpu: readers.cpuTimes(), deskMs: readers.deskCpuMs() };
  let onBattery = probe.onBattery();
  let powerReadAt = before.at;

  function tick(): Sample {
    const at = readers.now();
    const cpu = readers.cpuTimes();
    const deskMs = readers.deskCpuMs();
    const wallMs = Math.max(at - before.at, 1);
    const totalMs = Math.max(cpu.total - before.cpu.total, 1);
    const machine = ((cpu.busy - before.cpu.busy) / totalMs) * logicalCores;
    const desk = (deskMs - before.deskMs) / wallMs;
    const commands = commandsCores();
    // Desk's process and its commands are part of the machine's busy time, so the rest is what's left.
    const others = Math.max(machine - desk - commands, 0);
    before = { at, cpu, deskMs };

    if (at - powerReadAt >= POWER_EVERY_MS) {
      onBattery = probe.onBattery();
      powerReadAt = at;
    }
    latest = { at, logicalCores, cpu: { machine, desk, commands, others }, memory: probe.memory(), heat: probe.heat(), onBattery, disk: freeDisk(diskPaths()) };
    ring.push(latest);
    deps.onSample?.(latest);
    return latest;
  }

  return {
    tick,
    start() {
      if (timer) return;
      timer = setInterval(tick, deps.everyMs ?? SAMPLE_EVERY_MS);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
    latest: () => latest,
    // The newest `count` samples, oldest first
    recent: (count: number) => ring.last(count),
    // The last hour, oldest first
    history: () => ring.toArray(),
  };
}

export type Sampler = ReturnType<typeof createSampler>;
