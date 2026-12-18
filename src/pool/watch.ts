// What the owner's commands are using, read every 2 s while any runs (docs/spec/pool.md,
// "macOS: priority, variables and a watch"). Each command is a set of processes: the
// command's session, plus the children of every process already in the set, so a child
// that called setsid still counts while its parent lives. Nothing is spawned.
import { processTable } from "../sandbox/processes.ts";
import { defaultBudget, type Budget } from "./budget.ts";
import { memoryStopMessage } from "./memory-stop.ts";
import { probe, type Memory } from "./probe/index.ts";
import { killProcess, sessionOf, usageOf, type Usage } from "./procs.ts";

const SAMPLE_EVERY_MS = 2000;
// "Cores used" is the mean of the last 10 s, so a mark doesn't flicker with each sample.
const RECENT_SAMPLES = 5;
const MINUTE_MS = 60_000;

export type WatchDeps = {
  table(): number[][]; // live processes as [pid, parent pid]
  sessionOf(pid: number): number;
  usage(pid: number): Usage | undefined;
  kill(pid: number): void; // SIGKILL
  memory(): Memory;
  budget(): Budget;
  now(): number;
  everyMs?: number;
};

// usedMs is the process's own CPU plus that of the children it has reaped, as of the last sample.
type Member = { parent: number; usedMs: number };

type Command = {
  pid: number; // the session leader: the process desk spawned
  thread: string;
  workspace: string;
  stop(message: string): void; // ends the command, as Stop does
  isStopped: boolean;
  members: Map<number, Member>; // each process in the set at the last sample
  sampledAt: number;
  recent: number[]; // cores used over each of the last samples, newest last
  footprintBytes: number;
};

export function createWatch(deps: WatchDeps) {
  const commands = new Set<Command>();
  // Swap in use at each recent sample, to tell whether it grew by 1 GB in the last minute
  let swapSeen: { at: number; usedBytes: number }[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;

  // One scan finds every command's processes: a pid joins when it is in the
  // command's session, or when its parent is already in the set.
  function sample(): void {
    const at = deps.now();
    const parentOf = new Map<number, number>();
    const sessions = new Map<number, number>();
    for (const [pid, parent] of deps.table()) {
      parentOf.set(pid!, parent!);
      sessions.set(pid!, deps.sessionOf(pid!));
    }
    const memory = deps.memory();
    swapSeen = [...swapSeen, { at, usedBytes: memory.swapUsedBytes }].filter((seen) => at - seen.at <= MINUTE_MS);
    const swapGrowthBytes = memory.swapUsedBytes - Math.min(...swapSeen.map((seen) => seen.usedBytes));
    const { memoryBytes: budgetBytes, capacityBytes } = deps.budget();
    for (const command of commands) {
      const found = new Set([...command.members.keys(), command.pid].filter((pid) => parentOf.has(pid)));
      for (const [pid, session] of sessions) if (session === command.pid) found.add(pid);
      let grew = true;
      while (grew) {
        grew = false;
        for (const [pid, parent] of parentOf) {
          if (found.has(pid) || !found.has(parent)) continue;
          found.add(pid);
          grew = true;
        }
      }

      const members = new Map<number, Member>();
      let cpuMs = 0;
      let footprintBytes = 0;
      for (const pid of found) {
        const usage = deps.usage(pid);
        if (!usage) continue;
        // A process seen for the first time started within the last sample, so all its CPU is new.
        const usedMs = usage.cpuMs + usage.childCpuMs;
        cpuMs += Math.max(usedMs - (command.members.get(pid)?.usedMs ?? 0), 0);
        footprintBytes += usage.footprintBytes;
        members.set(pid, { parent: parentOf.get(pid)!, usedMs });
      }
      // A job that ended and was reaped by a parent still in the set is now inside
      // that parent's child time, so what the sample counted of it is taken off.
      for (const [pid, gone] of command.members) {
        if (members.has(pid) || !members.has(gone.parent)) continue;
        cpuMs -= gone.usedMs;
      }
      cpuMs = Math.max(cpuMs, 0);
      const wallMs = Math.max(at - command.sampledAt, 1);
      command.recent = [...command.recent, cpuMs / wallMs].slice(-RECENT_SAMPLES);
      Object.assign(command, { members, sampledAt: at, footprintBytes });

      const message = memoryStopMessage({ usedBytes: footprintBytes, budgetBytes, capacityBytes, memory, swapGrowthBytes });
      if (message && !command.isStopped) {
        command.isStopped = true;
        command.stop(message);
        // The command's own stop reaches only its session and its shell's descendants;
        // these were all alive in this scan, orphaned ones included.
        for (const pid of members.keys()) deps.kill(pid);
      }
    }
  }

  const meanCores = (command: Command) => command.recent.reduce((sum, cores) => sum + cores, 0) / Math.max(command.recent.length, 1);

  return {
    // Returns the call that ends the watch of this command.
    track(spec: { pid: number; thread: string; workspace: string; stop(message: string): void }): () => void {
      const command: Command = { ...spec, isStopped: false, members: new Map(), sampledAt: deps.now(), recent: [], footprintBytes: 0 };
      commands.add(command);
      if (!timer) {
        timer = setInterval(sample, deps.everyMs ?? SAMPLE_EVERY_MS);
        timer.unref();
      }
      return () => {
        commands.delete(command);
        if (commands.size > 0) return;
        clearInterval(timer);
        timer = undefined;
      };
    },
    sample,
    running: () => commands.size,
    workspaces: () => [...commands].map((command) => command.workspace),
    // All the commands' cores over the last sample
    commandsCores: () => [...commands].reduce((sum, command) => sum + (command.recent.at(-1) ?? 0), 0),
    // Each chat's cores, as the mean of the last 10 s
    coresByThread(): Map<string, number> {
      const byThread = new Map<string, number>();
      for (const command of commands) byThread.set(command.thread, (byThread.get(command.thread) ?? 0) + meanCores(command));
      return byThread;
    },
    // The memory each chat's commands hold now, as of the last sample
    footprintByThread(): Map<string, number> {
      const byThread = new Map<string, number>();
      for (const command of commands) byThread.set(command.thread, (byThread.get(command.thread) ?? 0) + command.footprintBytes);
      return byThread;
    },
  };
}

export type Watch = ReturnType<typeof createWatch>;

// Sized once, since the machine's cores and memory don't change while desk runs.
let budget: Budget | undefined;
const machineBudget = () => (budget ??= defaultBudget(probe.cores().logical, probe.memory().totalBytes));

export const commandWatch = createWatch({ table: processTable, sessionOf, usage: usageOf, kill: killProcess, memory: probe.memory, budget: machineBudget, now: Date.now });
