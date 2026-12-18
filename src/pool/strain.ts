// How the machine is doing, in one word and one reason (pool.md, "The meter").
// The word always comes with the reason, so the meter never relies on colour alone.
import type { Sample } from "./sampler.ts";
import { SAMPLE_EVERY_MS } from "./sampler.ts";

export type Strain = "calm" | "busy" | "strained";

const GIGABYTE = 1024 ** 3;
const BUSY_CPU_PERCENT = 75;
const BUSY_FOR_MS = 10_000;
// isolation.md's budgets: desk's event loop and the page must stay this quick
export const LOOP_P99_LIMIT_MS = 50;
export const INPUT_DELAY_P95_LIMIT_MS = 33;
const SWAP_GROWTH_LIMIT_BYTES = 1 * GIGABYTE;
const STALL_LIMIT_PERCENT = 10;
export const BUSY_SAMPLES = BUSY_FOR_MS / SAMPLE_EVERY_MS;
export const SWAP_WINDOW_SAMPLES = 60_000 / SAMPLE_EVERY_MS;

export type StrainInput = {
  // The last minute of samples, oldest first
  recent: Sample[];
  commandsRunning: number;
  // From metrics.db's newest rollups, when there are any
  loopP99Ms?: number;
  inputDelayP95Ms?: number;
};

export const cpuPercent = (sample: Sample) => (sample.cpu.machine / sample.logicalCores) * 100;

// Strained reasons come first, since the worst one is the one to tell the owner.
export function strainOf(input: StrainInput): { strain: Strain; reason: string } {
  const now = input.recent.at(-1);
  if (!now) return { strain: "calm", reason: "" };
  const { memory } = now;

  const swapBefore = Math.min(...input.recent.map((sample) => sample.memory.swapUsedBytes));
  const isSwapGrowing = memory.swapUsedBytes - swapBefore > SWAP_GROWTH_LIMIT_BYTES;
  const isMemoryFull = memory.pressure === "warn" || memory.pressure === "critical" || (memory.stallPercent ?? 0) > STALL_LIMIT_PERCENT;
  if (isMemoryFull || isSwapGrowing) return { strain: "strained", reason: "memory nearly full" };
  if (now.heat === "heavy" || now.heat === "trapping" || now.heat === "sleeping") return { strain: "strained", reason: "the machine is hot" };
  if ((input.loopP99Ms ?? 0) > LOOP_P99_LIMIT_MS) return { strain: "strained", reason: "desk is slow to answer" };
  if ((input.inputDelayP95Ms ?? 0) > INPUT_DELAY_P95_LIMIT_MS) return { strain: "strained", reason: "the page is slow to answer" };

  const lastTen = input.recent.slice(-BUSY_SAMPLES);
  const isCpuBusy = lastTen.length === BUSY_SAMPLES && lastTen.every((sample) => cpuPercent(sample) > BUSY_CPU_PERCENT);
  if (isCpuBusy) return { strain: "busy", reason: "CPU is busy" };
  if (now.heat === "moderate") return { strain: "busy", reason: "the machine is warm" };
  if (now.onBattery && input.commandsRunning > 0) return { strain: "busy", reason: "running commands on battery" };
  return { strain: "calm", reason: "" };
}
