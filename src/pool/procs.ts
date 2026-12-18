// What the watch reads about one process on macOS, through libproc like
// src/sandbox/processes.ts: a `ps` call cost 56 ms, these cost microseconds.
import { dlopen, FFIType } from "bun:ffi";

const libc =
  process.platform === "darwin"
    ? dlopen("/usr/lib/libSystem.B.dylib", {
        getsid: { args: [FFIType.i32], returns: FFIType.i32 },
        proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
        mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
      })
    : undefined;

export type Usage = { cpuMs: number; footprintBytes: number };

// rusage_info_v0 from sys/resource.h: a 16-byte uuid, then u64 fields. Of
// those, ri_user_time and ri_system_time are the 3rd and 4th, and
// ri_phys_footprint (what Activity Monitor calls memory) is the 10th.
const RUSAGE_INFO_V0 = 0;
const USER_TIME = 2;
const SYSTEM_TIME = 3;
const PHYS_FOOTPRINT = 9;
const FIELDS = 12;
const rusage = new BigUint64Array(FIELDS);

// The CPU times are in Mach ticks: a tick is nanoseconds on Intel, but 125/3 of
// them on Apple silicon.
const timebase = new Uint32Array(2);
libc?.symbols.mach_timebase_info(timebase);
const NS_PER_MS = 1_000_000;

export function sessionOf(pid: number): number {
  return libc?.symbols.getsid(pid) ?? -1;
}

// Undefined for a process that has exited, or one of another user's that can't be read.
export function usageOf(pid: number): Usage | undefined {
  if (!libc || libc.symbols.proc_pid_rusage(pid, RUSAGE_INFO_V0, rusage) !== 0) return undefined;
  const ticks = Number(rusage[USER_TIME]) + Number(rusage[SYSTEM_TIME]);
  return { cpuMs: (ticks * timebase[0]!) / timebase[1]! / NS_PER_MS, footprintBytes: Number(rusage[PHYS_FOOTPRINT]) };
}
