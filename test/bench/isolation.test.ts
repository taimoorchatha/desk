import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { benchScript, buildDesk, heavyMessage, SIZES } from "../../bench/isolation/desk.ts";
import { startProbe } from "../../bench/isolation/probe.ts";
import { checkoutRef, type Run, runScenario } from "../../bench/isolation/run.ts";
import { checkBudget } from "../../bench/isolation/budget.ts";
import { makeTree } from "../../bench/isolation/tree.ts";
import type { LlmRequest, ServerFrame } from "../../src/types.ts";

function block(ms: number) {
  const until = performance.now() + ms;
  while (performance.now() < until) {}
}

// The probe sees a block from its last tick, so it resolves a stall to within its 2 ms period.
test("a 100 ms block shows as a stall of at least 100 ms, less the probe's period", async () => {
  const probe = startProbe(2);
  await Bun.sleep(20);
  block(100);
  await Bun.sleep(20);
  probe.stop();
  expect(probe.summary().max).toBeGreaterThanOrEqual(98);
});

// The script streams 8 chunks 5 ms apart; the reply loop coalesces deltas
// every 16 ms, so the bus carries fewer live.text frames but the same text.
test("the light script's answer reaches the bus whole, each frame stamped with its publish time", async () => {
  const desk = await buildDesk();
  try {
    const post = (path: string, body: unknown) =>
      fetch(`http://${desk.host}${path}`, { method: "POST", headers: { ...desk.headers, "content-type": "application/json" }, body: JSON.stringify(body) });
    const thread = ((await (await post("/api/threads", {})).json()) as { id: string }).id;
    const frames: (ServerFrame & { ts?: number })[] = [];
    const answered = new Promise<void>((resolve) =>
      desk.bus.subscribe((frame) => {
        frames.push(frame);
        const isAnswer = frame.type === "event" && frame.event.type === "msg.assistant";
        if (isAnswer) resolve();
      }),
    );
    const sent = await post(`/api/threads/${thread}/messages`, { text: "a quick question", clientId: "c1" });
    expect(sent.ok).toBe(true);
    await answered;

    const deltas = frames.filter((frame) => frame.type === "live.text");
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.length).toBeLessThanOrEqual(8);
    expect(deltas.map((frame) => frame.delta).join("")).toBe("Sure, here is a short answer to that question.");
    expect(frames.every((frame) => typeof frame.ts === "number")).toBe(true);
  } finally {
    await desk.stop();
  }
});

// A request as the reply loop builds it: the owner's message, then `steps` tool rounds.
function request(text: string, steps: number): LlmRequest {
  const messages: LlmRequest["messages"] = [{ role: "user", content: [{ type: "text", text }] }];
  for (let step = 0; step < steps; step++) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: `t${step}`, name: "run_command", input: {} }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${step}`, content: "ok" }] });
  }
  return { model: "fake", effort: "medium", system: "", messages, tools: [], maxTokens: 1000 };
}

test("a heavy thread's message picks its work: three commands, then done", () => {
  const cmd = heavyMessage("cmd", "small");
  expect(benchScript(request(cmd, 0)).toolCalls).toEqual([{ name: "run_command", input: { command: "yes | head -c 10000000" } }]);
  expect(benchScript(request(cmd, 2)).toolCalls).toHaveLength(1);
  expect(benchScript(request(cmd, 3))).toEqual({ text: "done" });
  const stream = benchScript(request(heavyMessage("stream"), 0));
  expect(stream.text).toHaveLength(SIZES.full.streamBytes);
  expect(stream.chunks).toBe(5000);
  expect(benchScript(request("hello", 0)).chunks).toBe(8);
});

test("--sync sets the pragma on the bench desk's own database only; stats need a session", async () => {
  const normal = await buildDesk({ sync: "normal" });
  const full = await buildDesk({ sync: "full" });
  try {
    const synchronous = (desk: typeof normal) => desk.db.query("PRAGMA synchronous").get();
    expect(synchronous(normal)).toEqual({ synchronous: 1 });
    expect(synchronous(full)).toEqual({ synchronous: 2 });

    await Bun.sleep(20);
    const stats: any = await (await fetch(`http://${normal.host}/bench/stats?reset`, { headers: normal.headers })).json();
    expect(stats.delay.n).toBeGreaterThan(0);
    expect(stats.wallMs).toBeGreaterThan(0);
    expect(stats.rssMb).toBeGreaterThan(0);
    const stranger = await fetch(`http://${normal.host}/bench/stats`, { headers: { host: normal.host } });
    expect(stranger.ok).toBe(false);
  } finally {
    await normal.stop();
    await full.stop();
  }
});

// On macOS, making the browser sessions rewrites the list of browser hosts
// left from a crash, and ends them. desk's own list is in ~/.desk: a bench
// desk that used it would end the owner's browsers, and a fresh CI runner has
// no ~/.desk to write it in.
test.skipIf(process.platform !== "darwin")("the bench desk keeps its list of browser hosts in its own home", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "desk-bench-")));
  const desk = await buildDesk({ root });
  try {
    expect(readFileSync(join(root, "home", "browser-hosts.json"), "utf8")).toBe("[]");
  } finally {
    await desk.stop();
  }
});

test("a 1 s stream run reports every metric with a nonzero count", async () => {
  await inPrivateTemp(async (temp) => {
    const run = await runScenario({ kind: "stream", n: 1, tabs: 2, secs: 1, small: true });
    expect(readdirSync(temp).filter((name) => name.startsWith("desk-bench-ws-"))).toEqual([]);
    expect(run.turn.n).toBeGreaterThan(0);
    expect(run.delay.n).toBeGreaterThan(0);
    expect(run.frameDelay.n).toBeGreaterThan(0);
    expect(run.heavyTurns).toHaveLength(1);
    expect(run.cpuPct.desk).toBeGreaterThan(0);
    expect(run.mbToTab).toBeGreaterThan(0);
    expect(run.rssMb).toBeGreaterThan(0);
  });
}, 20_000);

// The bench outlives each desk it starts, and its performance clock drifts from
// the wall clock: here it reads 50 ms behind, as after a long run.
test("frame delay stays >= 0 when the bench's own clock has drifted", async () => {
  const savedHome = process.env.HOME;
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-bench-fakehome-")));
  const realNow = performance.now.bind(performance);
  const drift = spyOn(performance, "now").mockImplementation(() => realNow() - 50);
  try {
    const run = await runScenario({ kind: "none", n: 0, tabs: 1, secs: 1, small: true });
    expect(run.frameDelay.n).toBeGreaterThan(0);
    expect(run.frameDelay.p50).toBeGreaterThanOrEqual(0);
  } finally {
    drift.mockRestore();
    rmSync(process.env.HOME!, { recursive: true, force: true });
    process.env.HOME = savedHome;
  }
}, 20_000);

test("tree.ts makes the same tree twice", () => {
  const listing = (root: string) => {
    const files = [...new Bun.Glob("**/*.txt").scanSync(root)].sort();
    return files.map((file) => `${file}:${readFileSync(join(root, file), "utf8")}`);
  };
  const [first, second] = [0, 1].map(() => realpathSync(mkdtempSync(join(tmpdir(), "desk-bench-tree-"))));
  try {
    makeTree(first!, 250);
    makeTree(second!, 250);
    makeTree(second!, 250);
    expect(listing(first!)).toHaveLength(250);
    expect(listing(second!)).toEqual(listing(first!));
    expect(listing(first!).filter((file) => file.includes("needle"))).toHaveLength(5);
  } finally {
    for (const root of [first!, second!]) rmSync(root, { recursive: true, force: true });
  }
});

// A run as runScenario reports it, with every row under budget unless changed.
function run(kind: Run["kind"], change: Partial<Run> = {}): Run {
  const summary = (p50: number, p99: number, max = p99) => ({ n: 50, p50, p99, max });
  const base = { kind, n: kind === "none" ? 0 : 6, tabs: 1, secs: 15, small: false, label: "head" as const, load: 8 };
  const metrics = { turn: summary(45, 120), delay: summary(1, 20, 90), frameDelay: summary(1, 5), heavyTurns: kind === "none" ? [] : [2, 3], cpuPct: { desk: 10, children: 50 }, mbToTab: 3, rssMb: 40 };
  return { ...base, ...metrics, ...change };
}

test("the budget check passes runs under budget and names each row over it", () => {
  const idle = run("none");
  expect(checkBudget([idle, run("cmd"), run("walk")])).toEqual([]);
  expect(checkBudget([run("cmd")])).toEqual(["no idle run to compare the light turn with"]);

  const slow = run("cmd", { turn: { n: 50, p50: 1300, p99: 8600, max: 9000 }, heavyTurns: [0, 2] });
  expect(checkBudget([idle, slow])).toEqual([
    "cmd x6 tabs=1: light turn p50 1300.0 ms, over 75.0",
    "cmd x6 tabs=1: light turn p99 8600.0 ms, over 400.0",
    "cmd x6 tabs=1: a heavy thread finished 0 turns, under 1",
  ]);
  const stalled = run("walk", { delay: { n: 50, p50: 5, p99: 806, max: 1766 }, frameDelay: { n: 50, p50: 2, p99: 21, max: 30 } });
  expect(checkBudget([idle, stalled])).toHaveLength(3);
});

test("the p99 turn and the longest stall are judged on the median of a scenario's runs", () => {
  const stall = (max: number) => run("walk", { delay: { n: 50, p50: 1, p99: 20, max } });
  expect(checkBudget([run("none"), stall(510), stall(270), stall(128)])).toEqual([]);
  expect(checkBudget([run("none"), stall(510), stall(400), stall(128)])).toEqual(["walk x6 tabs=1: longest stall 400.0 ms, over 350.0"]);
});

test("--ref checks another commit out beside this one, with this checkout's node_modules", () => {
  const ref = checkoutRef("HEAD");
  try {
    expect(existsSync(join(ref.src, "bus.ts"))).toBe(true);
    expect(existsSync(join(ref.src, "../node_modules/zod"))).toBe(true);
  } finally {
    ref.remove();
  }
  expect(existsSync(ref.src)).toBe(false);
});

// Bench desks whose parent is the given process.
function benchDesks(parent: number): number[] {
  const found = Bun.spawnSync(["pgrep", "-f", "-P", String(parent), "isolation/desk.ts"]).stdout.toString();
  return found.split("\n").filter(Boolean).map(Number);
}

// A fake HOME and a private TMPDIR, so no other run's temp folders are counted.
async function inPrivateTemp(body: (temp: string) => Promise<void>) {
  const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "desk-bench-private-")));
  Object.assign(process.env, { HOME: temp, TMPDIR: temp });
  try {
    await body(temp);
  } finally {
    // Assigning undefined stores the string "undefined", and Linux runners
    // have no TMPDIR, so an unset variable is deleted, never assigned.
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(temp, { recursive: true, force: true });
  }
}

test("a scenario that throws leaves no desk running and no workspace", async () => {
  await inPrivateTemp(async (temp) => {
    // A title over 200 characters: the desk refuses the heavy thread once its workspace exists.
    const kind = "x".repeat(201) as Run["kind"];
    await expect(runScenario({ kind, n: 1, tabs: 1, secs: 1, small: true })).rejects.toThrow("/api/threads: 400");
    expect(benchDesks(process.pid)).toEqual([]);
    expect(readdirSync(temp).filter((name) => name.startsWith("desk-bench-ws-"))).toEqual([]);
  });
}, 20_000);

// Starts the bench CLI and sends it SIGTERM as soon as its desk exists, while
// that desk is still loading. Returns the desk's pid.
async function termBenchOnceDeskStarts(args: string[], whileRunning = () => {}): Promise<number> {
  // The desk gets no leash of its own, so it stops only if the bench's exit handler stops it.
  const options = { env: { ...process.env, DESK_NO_LEASH: "1" }, stdout: "ignore", stderr: "ignore" } as const;
  const bench = Bun.spawn(["bun", "--preload", join(import.meta.dir, "../leash.ts"), join(import.meta.dir, "../../bench/isolation/run.ts"), ...args], options);
  let desks: number[] = [];
  try {
    while (desks.length === 0) {
      await Bun.sleep(20);
      desks = benchDesks(bench.pid);
    }
    whileRunning();
  } finally {
    bench.kill("SIGTERM");
    await bench.exited;
  }
  return desks[0]!;
}

// Whether the desk stopped by itself. A loaded machine can take seconds to
// reap it, so this waits; one still running is killed, so a failure leaks nothing.
async function stoppedByItself(pid: number): Promise<boolean> {
  const isAlive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let waited = 0; waited < 10_000 && isAlive(); waited += 100) await Bun.sleep(100);
  if (!isAlive()) return true;
  process.kill(pid, "SIGKILL");
  return false;
}

test("a SIGTERM mid-run stops the desk and removes the --ref worktree", async () => {
  await inPrivateTemp(async (temp) => {
    const refs = () => Bun.spawnSync(["git", "worktree", "list"]).stdout.toString().split("\n").filter((line) => line.includes(temp));
    const args = ["--ref", "HEAD", "--kind", "cmd", "--n", "1", "--small", "--secs", "30", "--out", join(temp, "out.json")];
    const desk = await termBenchOnceDeskStarts(args, () => expect(refs()).toHaveLength(1));
    expect(await stoppedByItself(desk)).toBe(true);
    expect(refs()).toEqual([]);
  });
}, 60_000);

// Without --ref, nothing removes the desk's source from under it, so only the
// bench's exit handler can stop a desk that hasn't printed its port yet.
test("a SIGTERM while the desk is still loading stops it too", async () => {
  await inPrivateTemp(async (temp) => {
    const args = ["--kind", "cmd", "--n", "1", "--small", "--secs", "30", "--out", join(temp, "out.json")];
    const desk = await termBenchOnceDeskStarts(args);
    expect(await stoppedByItself(desk)).toBe(true);
  });
}, 60_000);
