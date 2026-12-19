// The Linux readers. Each parser takes the file's text, so fixtures test it.
import { readFileSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import type { Cores, Memory, Probe } from "./types.ts";

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return ""; // a kernel built without it, or a sandbox that hides it
  }
}

function kibibytes(meminfo: string, name: string): number {
  const line = meminfo.split("\n").find((row) => row.startsWith(`${name}:`));
  const kib = Number(line?.split(/\s+/)[1]);
  return Number.isFinite(kib) ? kib * 1024 : 0;
}

// MemAvailable is the kernel's estimate of memory for new programs without
// swapping; MemFree alone ignores the cache that can be dropped.
export function parseMeminfo(meminfo: string): Omit<Memory, "stallPercent"> {
  const swapTotalBytes = kibibytes(meminfo, "SwapTotal");
  return {
    totalBytes: kibibytes(meminfo, "MemTotal"),
    availableBytes: kibibytes(meminfo, "MemAvailable"),
    swapTotalBytes,
    swapUsedBytes: swapTotalBytes - kibibytes(meminfo, "SwapFree"),
  };
}

// /proc/pressure/memory: "some avg10=1.50 avg60=0.40 avg300=0.10 total=123"
export function parsePressure(pressure: string): number | undefined {
  const some = pressure.split("\n").find((row) => row.startsWith("some "));
  const avg10 = some?.match(/avg10=([\d.]+)/)?.[1];
  return avg10 === undefined ? undefined : Number(avg10);
}

// One "package_id:core_id" per logical CPU; hyperthreads share a pair.
export function countPhysicalCores(pairs: string[]): number {
  return new Set(pairs).size;
}

// `cpufreq` and `cpuidle` sit beside `cpu0`, so the folder names are matched whole.
export function readEach(directory: string, file: string, folder: RegExp): string[] {
  try {
    // Sorted, because readdir promises no order, and callers pair two reads by index.
    const names = readdirSync(directory).filter((name) => folder.test(name)).sort();
    return names.map((name) => readText(`${directory}/${name}/${file}`));
  } catch {
    return [];
  }
}

// Takes the folder so a fixture tree can stand in for /sys/devices/system/cpu.
export function readCores(cpus: string, logical: number): Cores {
  const packages = readEach(cpus, "topology/physical_package_id", /^cpu\d+$/);
  const coreIds = readEach(cpus, "topology/core_id", /^cpu\d+$/);
  // An offline CPU keeps its cpuN folder but loses topology/, so only CPUs with a core id count.
  const pairs = coreIds.flatMap((id, index) => (id.trim() === "" ? [] : [`${packages[index]?.trim()}:${id.trim()}`]));
  // A container can hide the topology: then every CPU counts as a core.
  const physical = pairs.length > 0 ? countPhysicalCores(pairs) : logical;
  return { physical, logical };
}

// Batteries are found by what the kernel says they are, not by name: ACPI says
// BAT0, but Snapdragon X says qcom-battmgr-bat and Asahi says macsmc-battery.
export function readOnBattery(supplies: string): boolean {
  const types = readEach(supplies, "type", /./);
  const scopes = readEach(supplies, "scope", /./);
  const statuses = readEach(supplies, "status", /./);
  return statuses.some((status, index) => {
    const isBattery = types[index]?.trim() === "Battery";
    // A mouse's or keyboard's battery has scope Device; only the machine's own counts.
    const powersDevice = scopes[index]?.trim() === "Device";
    const isDischarging = status.trim() === "Discharging";
    return isBattery && !powersDevice && isDischarging;
  });
}

export const linuxProbe: Probe = {
  cores: () => readCores("/sys/devices/system/cpu", availableParallelism()),

  memory(): Memory {
    const stallPercent = parsePressure(readText("/proc/pressure/memory"));
    return { ...parseMeminfo(readText("/proc/meminfo")), stallPercent };
  },

  heat: () => undefined,

  onBattery: () => readOnBattery("/sys/class/power_supply"),
};
