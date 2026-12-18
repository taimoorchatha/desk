import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { commandWatch, createWatch, type WatchDeps } from "../../src/pool/watch.ts";
import { processTable } from "../../src/sandbox/processes.ts";
import { sessionOf, usageOf } from "../../src/pool/procs.ts";

const noStop = () => {};
const calm = { totalBytes: 16e9, availableBytes: 8e9, swapTotalBytes: 0, swapUsedBytes: 0 };
const roomy = { cores: 2, memoryBytes: 6e9, capacityCores: 6, capacityBytes: 12e9 };

// A world of processes the test edits: each has a parent, a session and the CPU ms it has used.
function world() {
  const procs = new Map<number, { parent: number; session: number; cpuMs: number; bytes: number }>();
  const clock = { at: 0 };
  const deps: WatchDeps = {
    table: () => [...procs].map(([pid, p]) => [pid, p.parent]),
    sessionOf: (pid) => procs.get(pid)?.session ?? -1,
    usage: (pid) => (procs.has(pid) ? { cpuMs: procs.get(pid)!.cpuMs, footprintBytes: procs.get(pid)!.bytes } : undefined),
    memory: () => calm,
    budget: () => roomy,
    now: () => clock.at,
  };
  const add = (pid: number, parent: number, session: number, bytes = 100) => procs.set(pid, { parent, session, cpuMs: 0, bytes });
  // Moves time on by 2 s; each process in `burn` used that many cores of it.
  function pass(burn: Record<number, number>) {
    clock.at += 2000;
    for (const [pid, cores] of Object.entries(burn)) procs.get(Number(pid))!.cpuMs += cores * 2000;
  }
  return { procs, deps, add, pass };
}

test("a command's cores are its processes' CPU over the sample, children and session mates included", () => {
  const { deps, add, pass } = world();
  const watch = createWatch(deps);
  add(10, 1, 10); // the command's shell
  add(11, 10, 10); // its child
  add(12, 1, 10); // a job whose parent exited, still in the session
  add(99, 1, 99); // somebody else's
  watch.track({ pid: 10, thread: "t1", workspace: "/ws", stop: noStop });
  pass({ 10: 0.1, 11: 1, 12: 0.5, 99: 3 });
  watch.sample();
  expect(watch.commandsCores()).toBeCloseTo(1.6);
  expect(watch.running()).toBe(1);
});

test("a child that called setsid is found through its parent and stays counted once seen", () => {
  const { procs, deps, add, pass } = world();
  const watch = createWatch(deps);
  add(10, 1, 10);
  watch.track({ pid: 10, thread: "t1", workspace: "/ws", stop: noStop });
  add(20, 10, 20); // a build daemon: a new session, but its parent is in the set
  pass({ 20: 1 });
  watch.sample();
  expect(watch.commandsCores()).toBeCloseTo(1);
  procs.delete(10); // the parent exits
  add(21, 20, 20); // the daemon's own child is found through the daemon
  pass({ 20: 1, 21: 1 });
  watch.sample();
  expect(watch.commandsCores()).toBeCloseTo(2);
});

test("a setsid child whose parent exits before any sample saw it is never counted (pool.md's honest limit)", () => {
  const { procs, deps, add, pass } = world();
  const watch = createWatch(deps);
  add(10, 1, 10);
  watch.track({ pid: 10, thread: "t1", workspace: "/ws", stop: noStop });
  add(20, 10, 20);
  procs.delete(10);
  pass({ 20: 3 });
  watch.sample();
  expect(watch.commandsCores()).toBe(0);
});

test("CPU already counted is not counted again, and a vanished process adds nothing", () => {
  const { procs, deps, add, pass } = world();
  const watch = createWatch(deps);
  add(10, 1, 10);
  add(11, 10, 10);
  watch.track({ pid: 10, thread: "t1", workspace: "/ws", stop: noStop });
  pass({ 10: 1, 11: 1 });
  watch.sample();
  procs.delete(11);
  pass({ 10: 0.5 });
  watch.sample();
  expect(watch.commandsCores()).toBeCloseTo(0.5);
});

test("each chat's cores are the mean of its commands' last samples, summed", () => {
  const { deps, add, pass } = world();
  const watch = createWatch(deps);
  add(10, 1, 10);
  add(30, 1, 30);
  watch.track({ pid: 10, thread: "chat-a", workspace: "/ws", stop: noStop });
  watch.track({ pid: 30, thread: "chat-a", workspace: "/ws", stop: noStop });
  pass({ 10: 2, 30: 1 });
  watch.sample();
  pass({ 10: 0, 30: 1 });
  watch.sample();
  expect(watch.coresByThread().get("chat-a")).toBeCloseTo(2);
});

test("ending the last command stops the timer, and an idle watch has none", async () => {
  const { deps, add } = world();
  let samples = 0;
  const watch = createWatch({ ...deps, everyMs: 10, table: () => (samples++, deps.table()) });
  await Bun.sleep(40);
  expect(samples).toBe(0);
  add(10, 1, 10);
  const end = watch.track({ pid: 10, thread: "t", workspace: "/ws", stop: noStop });
  await Bun.sleep(60);
  expect(samples).toBeGreaterThan(1);
  end();
  const seen = samples;
  await Bun.sleep(40);
  expect(samples).toBe(seen);
  expect(watch.running()).toBe(0);
});

const children: ReturnType<typeof spawn>[] = [];
afterEach(() => children.forEach((child) => child.kill("SIGKILL")));

test.skipIf(process.platform !== "darwin")("on this Mac, two busy background jobs in a command's session are seen", async () => {
  const child = spawn("/bin/sh", ["-c", "yes >/dev/null & yes >/dev/null & wait"], { detached: true, stdio: "ignore" });
  children.push(child);
  const end = commandWatch.track({ pid: child.pid!, thread: "real", workspace: "/ws", stop: noStop });
  await Bun.sleep(700);
  commandWatch.sample();
  await Bun.sleep(1000);
  commandWatch.sample();
  const cores = commandWatch.commandsCores();
  end();
  process.kill(-child.pid!, "SIGKILL");
  expect(cores).toBeGreaterThan(0.5);
  expect(processTable().length).toBeGreaterThan(0);
  expect(usageOf(process.pid)!.footprintBytes).toBeGreaterThan(0);
  expect(sessionOf(process.pid)).toBeGreaterThan(0);
});
