// Browser hosts left running after desk itself was killed, on macOS
// (docs/spec/browser.md, "Leftovers after a crash"). desk records each open
// host's pid, which also names its session, with the process's start time and
// executable. At its next start it ends a session only while both still match:
// by then the pid may belong to another program, whose session must survive.
// On Linux there is no file: bwrap's --die-with-parent ends the host with desk.
import { dlopen, FFIType } from "bun:ffi";
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { killTree } from "../sandbox/index.ts";

// The spec reads these with `ps -o lstart=,comm=`. Spawning ps outside the
// sandbox is refused by test/sandbox/audit.test.ts, a guard rail, so they come
// from libproc, as src/sandbox/processes.ts reads the process table.
const libc =
  process.platform === "darwin"
    ? dlopen("/usr/lib/libSystem.B.dylib", {
        proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
        proc_pidpath: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      })
    : undefined;

// struct proc_bsdinfo in sys/proc_info.h: 136 bytes, with the start time's
// seconds at offset 120 and microseconds at 128.
const PROC_PIDTBSDINFO = 3;
const BSDINFO_SIZE = 136;
const START_SECONDS = 120;
const START_MICROSECONDS = 128;
const PATH_SIZE = 4096;

// "<start seconds>.<microseconds> <executable>", or undefined once the pid has gone.
export function identityOf(pid: number): string | undefined {
  if (!libc) return undefined;
  const info = new Uint8Array(BSDINFO_SIZE);
  if (libc.symbols.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, info, BSDINFO_SIZE) !== BSDINFO_SIZE) return undefined;
  const view = new DataView(info.buffer);
  const microseconds = String(view.getBigUint64(START_MICROSECONDS, true)).padStart(6, "0");
  const started = `${view.getBigUint64(START_SECONDS, true)}.${microseconds}`;
  const path = new Uint8Array(PATH_SIZE);
  const length = libc.symbols.proc_pidpath(pid, path, PATH_SIZE);
  if (length <= 0) return undefined;
  return `${started} ${new TextDecoder().decode(path.subarray(0, length))}`;
}

const entries = z.array(z.object({ pid: z.number().int().positive(), identity: z.string() }));
export type HostEntry = z.infer<typeof entries>[number];

export function writeHostEntries(file: string, list: HostEntry[]): void {
  writeFileSync(file, JSON.stringify(list), { mode: 0o600 });
}

// Run once, as desk starts, before any host of its own is open.
export function endLeftoverHosts(file: string): void {
  let list: HostEntry[] = [];
  try {
    list = entries.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    // No file, or one desk can't read: there is nothing it can safely end.
  }
  for (const entry of list) {
    if (identityOf(entry.pid) === entry.identity) killTree(entry.pid);
  }
  writeHostEntries(file, []);
}
