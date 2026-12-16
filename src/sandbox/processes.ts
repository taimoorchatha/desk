// Ending every process a command started. Each command starts as the leader
// of a new session (spawn's detached option calls setsid). Background jobs,
// `set -m` jobs, nohup and double forks all stay in that session, even once
// their parent has exited; only a process that calls setsid itself leaves it,
// and is caught as a descendant while its parent still runs. On Linux, bwrap's
// pid namespace already ends everything with the command.
import { dlopen, FFIType } from "bun:ffi";

// getsid(2): macOS's ps can't show session ids.
const libc =
  process.platform === "darwin"
    ? dlopen("/usr/lib/libSystem.B.dylib", { getsid: { args: [FFIType.i32], returns: FFIType.i32 } })
    : undefined;

function send(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(pid, signal);
  } catch {} // already gone
}

// Live processes as [pid, parent pid]. Zombies are already dead.
function processTable(): number[][] {
  const ps = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,stat="]);
  const rows = ps.stdout.toString().trim().split("\n").map((line) => line.trim().split(/\s+/));
  const live = rows.filter((row) => !row[2]!.startsWith("Z"));
  return live.map((row) => [Number(row[0]), Number(row[1])]);
}

function sessionMembers(sid: number): number[] {
  if (!libc) return [];
  const pids = processTable().map(([pid]) => pid!);
  return pids.filter((pid) => libc.symbols.getsid(pid) === sid);
}

// Kills `start` and all their descendants. Every process found is stopped
// before the next scan, so none can start a child the scan misses.
function killAll(start: number[]): void {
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
