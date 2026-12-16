// Ending every process a command started. Each command starts as the leader
// of a new session (spawn's detached option calls setsid). Background jobs,
// `set -m` jobs, nohup and double forks all stay in that session, even once
// their parent has exited; only a process that calls setsid itself leaves it,
// and is caught as a descendant while its parent still runs. On Linux, bwrap's
// pid namespace already ends everything with the command.
import { dlopen, FFIType } from "bun:ffi";

// The process table comes from libproc rather than `ps`, which took 30 to 190
// ms of the event loop per scan, twice after every sandboxed command. getsid
// is here because macOS's ps can't show session ids.
const libc =
  process.platform === "darwin"
    ? dlopen("/usr/lib/libSystem.B.dylib", {
        proc_listallpids: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
        proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
        getsid: { args: [FFIType.i32], returns: FFIType.i32 },
      })
    : undefined;

// struct proc_bsdshortinfo in sys/proc_info.h: 64 bytes, ppid at offset 4 and
// status at 12. The short form, unlike PROC_PIDTBSDINFO, can be read for
// other users' processes.
const PROC_PIDT_SHORTBSDINFO = 13;
const SHORTINFO_SIZE = 64;
const SZOMB = 5;
const info = new Uint8Array(SHORTINFO_SIZE);
const infoView = new DataView(info.buffer);

function send(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(pid, signal);
  } catch {} // already gone
}

// Live processes as [pid, parent pid]. Zombies are already dead, and a
// process that exits during the scan is skipped. Off macOS there is no scan:
// bwrap's pid namespace already ends everything with the command.
export function processTable(): number[][] {
  if (!libc) return [];
  // Room for processes started between the two calls.
  const room = libc.symbols.proc_listallpids(null, 0) + 64;
  const pids = new Int32Array(room);
  const count = libc.symbols.proc_listallpids(pids, pids.byteLength);
  const table: number[][] = [];
  for (const pid of pids.subarray(0, count)) {
    const read = libc.symbols.proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, info, SHORTINFO_SIZE);
    if (read !== SHORTINFO_SIZE) continue;
    if (infoView.getUint32(12, true) === SZOMB) continue;
    table.push([pid, infoView.getUint32(4, true)]);
  }
  return table;
}

function sessionMembers(sid: number): number[] {
  if (!libc) return [];
  const pids = processTable().map(([pid]) => pid!);
  return pids.filter((pid) => libc.symbols.getsid(pid) === sid);
}

// Kills `start` and all their descendants. Every process found is stopped
// before the next scan, so none can start a child the scan misses.
function killAll(start: number[]): void {
  if (start.length === 0) return;
  const tree = new Set(start);
  let grew = true;
  while (grew) {
    for (const member of tree) send(member, "SIGSTOP");
    const size = tree.size;
    for (const [child, parent] of processTable()) {
      if (tree.has(parent!)) tree.add(child!);
    }
    grew = tree.size > size;
  }
  for (const member of tree) send(member, "SIGKILL");
}

// A command that is still running: its own `pid`, which also names its
// session and process group, and everything it started.
export function killTree(pid: number): void {
  killAll([pid, ...sessionMembers(pid)]);
  send(-pid, "SIGKILL");
}

// A command whose process has exited and been reaped. Its pid may already
// belong to another process, so it is never signalled; only the processes a
// scan finds still in its session are. Off macOS this finds none; its process
// group is signalled instead, an id that can't be reused while it has members.
export function killLeftovers(sid: number): void {
  killAll(sessionMembers(sid));
  if (!libc) send(-sid, "SIGKILL");
}
