// When a command that is using far too much memory is stopped (pool.md,
// "macOS: priority, variables and a watch"). macOS has no memory cap, so the
// watch stops one itself: a command at twice its budget once the machine is
// running low, or any command past all the memory commands may use.
import type { Memory } from "./probe/index.ts";

const GIGABYTE = 1024 ** 3;
const STOP_FACTOR = 2;
const SWAP_GROWTH_LIMIT_BYTES = 1 * GIGABYTE;
// Linux's "some avg10" memory stall, in percent, from which memory counts as low
const STALL_LOW_PERCENT = 10;

export type MemoryStopInput = { usedBytes: number; budgetBytes: number; capacityBytes: number; memory: Memory; swapGrowthBytes: number };

export function isMemoryLow(memory: Memory, swapGrowthBytes: number): boolean {
  const isPressured = memory.pressure === "warn" || memory.pressure === "critical";
  const isStalling = (memory.stallPercent ?? 0) > STALL_LOW_PERCENT;
  return isPressured || isStalling || swapGrowthBytes > SWAP_GROWTH_LIMIT_BYTES;
}

const gb = (bytes: number) => (bytes / GIGABYTE).toFixed(1);
const ADVICE = "Run it with fewer workers; memory grows with them.";

// The words the command's result says, or undefined when it may go on.
export function memoryStopMessage(input: MemoryStopInput): string | undefined {
  const { usedBytes, budgetBytes, capacityBytes } = input;
  if (usedBytes > capacityBytes) {
    return `Stopped: it used ${gb(usedBytes)} GB, more than the ${gb(capacityBytes)} GB desk lets commands use in all. ${ADVICE}`;
  }
  const isFarOverBudget = usedBytes > budgetBytes * STOP_FACTOR;
  if (isFarOverBudget && isMemoryLow(input.memory, input.swapGrowthBytes)) {
    return `Stopped: it used ${gb(usedBytes)} GB, more than twice its ${gb(budgetBytes)} GB budget, while the machine was running out of memory. ${ADVICE}`;
  }
  return undefined;
}
