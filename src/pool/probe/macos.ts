// The macOS reads, through bun:ffi so that nothing is spawned: a `pmset` or
// `sysctl` call costs tens of milliseconds, a read here costs microseconds.
import { dlopen, FFIType } from "bun:ffi";
import { availableParallelism, freemem, totalmem } from "node:os";
import type { Cores, Heat, Memory, Probe } from "./types.ts";

const SYSTEM = "/usr/lib/libSystem.B.dylib";
const IOKIT = "/System/Library/Frameworks/IOKit.framework/IOKit";

// Opened on the first read, so importing this file on Linux costs nothing.
let system: ReturnType<typeof openSystem> | undefined;
let iokit: ReturnType<typeof openIokit> | undefined;

function openSystem() {
  return dlopen(SYSTEM, {
    sysctlbyname: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
      returns: FFIType.i32,
    },
    notify_register_check: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
    notify_get_state: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.u32 },
  });
}

function openIokit() {
  return dlopen(IOKIT, { IOPSGetTimeRemainingEstimate: { args: [], returns: FFIType.f64 } });
}

function cString(text: string): Buffer {
  return Buffer.from(`${text}\0`);
}

// Reads a sysctl into `into`. False when the name doesn't exist, as the
// perflevel names don't on Intel.
function sysctl(name: string, into: Uint8Array): boolean {
  system ??= openSystem();
  const size = new BigUint64Array([BigInt(into.byteLength)]);
  return system.symbols.sysctlbyname(cString(name), into, size, null, 0n) === 0;
}

function sysctlNumber(name: string): number | undefined {
  const value = new Int32Array(1);
  return sysctl(name, new Uint8Array(value.buffer)) ? value[0] : undefined;
}

// struct xsw_usage in sys/sysctl.h: three u64 (total, avail, used), then
// the page size and the encrypted flag.
function readSwap(): { totalBytes: number; usedBytes: number } {
  const usage = new BigUint64Array(4);
  if (!sysctl("vm.swapusage", new Uint8Array(usage.buffer))) return { totalBytes: 0, usedBytes: 0 };
  return { totalBytes: Number(usage[0]), usedBytes: Number(usage[2]) };
}

// Undocumented, but 1, 2 and 4 match DISPATCH_MEMORYPRESSURE_NORMAL, _WARN
// and _CRITICAL.
const PRESSURE_LEVELS: Record<number, Memory["pressure"]> = { 1: "normal", 2: "warn", 4: "critical" };

const HEAT_LEVELS: Heat[] = ["nominal", "moderate", "heavy", "trapping", "sleeping"];
let heatToken: number | undefined;

// The notify key is registered once; reading its state afterwards is cheap.
function readHeat(): Heat | undefined {
  system ??= openSystem();
  if (heatToken === undefined) {
    const token = new Int32Array(1);
    const name = cString("com.apple.system.thermalpressurelevel");
    if (system.symbols.notify_register_check(name, token) !== 0) return undefined;
    heatToken = token[0];
  }
  const state = new BigUint64Array(1);
  if (system.symbols.notify_get_state(heatToken!, state) !== 0) return undefined;
  return HEAT_LEVELS[Number(state[0])];
}

// IOPSGetTimeRemainingEstimate returns -2 (kIOPSTimeRemainingUnlimited) on
// mains power and -1 when the time is unknown; a machine with no battery
// reports unlimited.
const ON_MAINS = -2;

export const macProbe: Probe = {
  cores(): Cores {
    const physical = sysctlNumber("hw.physicalcpu") ?? availableParallelism();
    const logical = sysctlNumber("hw.logicalcpu") ?? availableParallelism();
    const performance = sysctlNumber("hw.perflevel0.physicalcpu");
    const efficiency = sysctlNumber("hw.perflevel1.physicalcpu");
    // Intel Macs have one level, which isn't a performance and efficiency split.
    if (efficiency === undefined) return { physical, logical };
    return { physical, logical, performance, efficiency };
  },

  memory(): Memory {
    const swap = readSwap();
    const level = sysctlNumber("kern.memorystatus_vm_pressure_level");
    return {
      totalBytes: totalmem(),
      availableBytes: freemem(),
      swapTotalBytes: swap.totalBytes,
      swapUsedBytes: swap.usedBytes,
      pressure: level === undefined ? undefined : PRESSURE_LEVELS[level],
    };
  },

  heat: readHeat,

  onBattery(): boolean {
    iokit ??= openIokit();
    return iokit.symbols.IOPSGetTimeRemainingEstimate() !== ON_MAINS;
  },
};
