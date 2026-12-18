// What one command may use, and what all of them may use together, sized to
// the machine (docs/spec/pool.md, "Slots and the line"). Until the owner's
// limits and the slots arrive, these are the fixed defaults.
const GIGABYTE = 1024 ** 3;
const RESERVED_CORES = 2; // kept for the owner's own apps
const RESERVED_MEMORY_SHARE = 0.25; // kept for the owner and the system
const CORES_PER_COMMAND = 2;
const MIN_MEMORY_BYTES = 1 * GIGABYTE;
const MEMORY_STEP_BYTES = 0.5 * GIGABYTE;

export type Budget = { cores: number; memoryBytes: number; capacityCores: number; capacityBytes: number };

// On 16 threads and 64 GB: 14 cores and 48 GB for commands, so 2 cores and 6.5 GB each.
export function defaultBudget(logicalCores: number, totalBytes: number): Budget {
  const capacityCores = Math.max(logicalCores - RESERVED_CORES, 1);
  const capacityBytes = totalBytes * (1 - RESERVED_MEMORY_SHARE);
  const cores = Math.min(CORES_PER_COMMAND, capacityCores);
  const share = (capacityBytes * cores) / capacityCores;
  const memoryBytes = Math.max(Math.floor(share / MEMORY_STEP_BYTES) * MEMORY_STEP_BYTES, MIN_MEMORY_BYTES);
  return { cores, memoryBytes, capacityCores, capacityBytes };
}
