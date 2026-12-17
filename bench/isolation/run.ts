// The isolation bench: a light chat asks a short question every ~200 ms while
// N heavy chats loop beside it, against a bench desk in its own process, so
// the tab's timing never shares desk's event loop. Saves every server metric
// in isolation.md's budget to bench/results/ as JSON.
//   bun bench/isolation/run.ts [--kind mix] [--n 6] [--secs 15] [--tabs 1] [--repeat 3]
//     [--small] [--sync full|normal] [--ref <commit>] [--budget] [--out <file>]
// With no --kind it runs the full set: cmd, spawns, walk, mix and stream, and
// stream with 4 tabs. An idle run (no heavy thread) always goes first.
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { checkBudget } from "./budget.ts";
import { heavyMessage, type HeavyKind, tempFolder } from "./desk.ts";
import { type Summary, summarize } from "./probe.ts";
import { makeTree } from "./tree.ts";

export type Scenario = { kind: HeavyKind | "mix" | "none"; n: number; tabs: number; secs: number; small: boolean; sync?: "full" | "normal"; src?: string };
const MIX: HeavyKind[] = ["stream", "cmd", "walk", "spawns"];

function spawnDesk(scenario: Scenario) {
  const args = [...(scenario.sync ? ["--sync", scenario.sync] : []), ...(scenario.src ? ["--src", scenario.src] : [])];
  return Bun.spawn(["bun", join(import.meta.dir, "desk.ts"), ...args], { stdout: "pipe", stderr: "inherit" });
}

async function deskReady(child: ReturnType<typeof spawnDesk>) {
  const reader = child.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("the bench desk exited before it was ready");
    text += new TextDecoder().decode(value);
  }
  const { port, token } = JSON.parse(text.split("\n")[0]!) as { port: number; token: string };
  const host = `127.0.0.1:${port}`;
  return { child, host, headers: { host, origin: `http://${host}`, cookie: `desk_session_${port}=${token}` } };
}

export async function runScenario(scenario: Scenario) {
  const child = spawnDesk(scenario);
  const workspaces: string[] = [];
  const sockets: WebSocket[] = [];
  // A throw, Ctrl-C or a kill mid-run must not leave the desk serving and
  // running commands, or its workspaces on disk. The CLI exits on a signal.
  // Set before the desk is ready: a signal while it loads would orphan it.
  const cleanUp = () => {
    for (const ws of sockets) ws.close();
    child.kill();
    for (const workspace of workspaces) rmSync(workspace, { recursive: true, force: true });
  };
  process.once("exit", cleanUp);
  try {
    return await measure(scenario, await deskReady(child), workspaces, sockets);
  } finally {
    process.off("exit", cleanUp);
    cleanUp();
    await child.exited;
  }
}

type Desk = Awaited<ReturnType<typeof deskReady>>;

async function measure(scenario: Scenario, desk: Desk, workspaces: string[], sockets: WebSocket[]) {
  const api = async (path: string, body?: unknown) => {
    const init = body === undefined ? { headers: desk.headers } : { method: "POST", headers: { ...desk.headers, "content-type": "application/json" }, body: JSON.stringify(body) };
    const res = await fetch(`http://${desk.host}${path}`, init);
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return res.json() as Promise<any>;
  };

  const files = scenario.small ? 10_000 : 50_000;
  const tree = join(tmpdir(), `desk-bench-tree-${files}`);
  const light: string = (await api("/api/threads", { title: "light" })).id;
  const heavy: { id: string; kind: HeavyKind; turns: number }[] = [];
  for (let i = 0; i < scenario.n; i++) {
    const kind = scenario.kind === "mix" ? MIX[i % 4]! : (scenario.kind as HeavyKind);
    let workspace = tree;
    if (kind === "walk") {
      makeTree(tree, files);
    } else {
      workspace = tempFolder("desk-bench-ws-");
      workspaces.push(workspace);
    }
    heavy.push({ id: (await api("/api/threads", { title: kind, workspace })).id, kind, turns: 0 });
  }

  // The first tab times the light chat's frames and counts bytes; the others only receive.
  const frameDelays: number[] = [];
  const ended = new Map<string, () => void>();
  let bytes = 0;
  function onFrame(data: string) {
    bytes += data.length;
    // Date.now() on both ends: each process's performance clock drifts from the
    // wall clock at its own rate (about 2 ms a minute here), and this one lives
    // through every scenario while each desk is new.
    const received = Date.now();
    if (data.length > 100_000) return; // a heavy chat's big event: nothing to time
    const frame = JSON.parse(data);
    const thread = frame.thread ?? frame.event?.thread;
    if (thread === light && frame.ts) frameDelays.push(received - frame.ts);
    if (frame.type !== "event") return;
    const isAnswer = thread === light && frame.event.type === "msg.assistant";
    if (isAnswer || frame.event.type === "execution.ended") ended.get(thread)?.();
  }
  for (let tab = 0; tab < scenario.tabs; tab++) {
    // Bun's WebSocket accepts headers; its types only describe the browser constructor.
    const ws = new WebSocket(`ws://${desk.host}/api/live`, { headers: desk.headers } as unknown as string[]);
    if (tab === 0) ws.onmessage = (e) => onFrame(String(e.data));
    await new Promise((resolve) => (ws.onopen = resolve));
    ws.send(JSON.stringify({ type: "hello", after: 0 }));
    sockets.push(ws);
  }

  let sent = 0;
  async function turn(thread: string, text: string) {
    const done = new Promise<void>((resolve) => ended.set(thread, resolve));
    await api(`/api/threads/${thread}/messages`, { text, clientId: `c${sent++}` });
    await done;
  }
  const turnMs: number[] = [];
  await turn(light, "warm up");
  await api("/bench/stats?reset");
  frameDelays.length = 0;
  bytes = 0;
  let running = true;
  const loops = heavy.map(async (h) => {
    while (running) {
      await turn(h.id, heavyMessage(h.kind, scenario.small ? "small" : "full"));
      if (running) h.turns++;
    }
  });
  const deadline = performance.now() + scenario.secs * 1000;
  while (performance.now() < deadline) {
    const started = performance.now();
    await turn(light, "a quick question");
    turnMs.push(performance.now() - started);
    await Bun.sleep(150);
  }
  const stats = await api("/bench/stats");
  running = false;
  for (const h of heavy) await api(`/api/threads/${h.id}/stop`, {});
  await Promise.race([Promise.all(loops), Bun.sleep(5000)]);

  return {
    ...scenario,
    turn: summarize(turnMs),
    delay: stats.delay as Summary,
    frameDelay: summarize(frameDelays),
    heavyTurns: heavy.map((h) => h.turns),
    cpuPct: { desk: (100 * stats.cpuMs) / stats.wallMs, children: (100 * stats.childCpuMs) / stats.wallMs },
    mbToTab: bytes / 1e6,
    rssMb: stats.rssMb as number,
  };
}

export type Run = Awaited<ReturnType<typeof measure>> & { label: "head" | "ref"; load: number };

const repo = join(import.meta.dir, "../..");
function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", repo, ...args]);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

// Another commit's code, checked out beside this one, borrowing its node_modules.
export function checkoutRef(commit: string) {
  const folder = tempFolder("desk-bench-ref-");
  git("worktree", "add", "--detach", folder, commit);
  symlinkSync(join(repo, "node_modules"), join(folder, "node_modules"));
  return { src: join(folder, "src"), remove: () => git("worktree", "remove", "--force", folder) };
}

if (import.meta.main) {
  const text = { type: "string" } as const;
  const options = { kind: text, n: text, secs: text, tabs: text, repeat: text, sync: text, ref: text, out: text, small: { type: "boolean" }, budget: { type: "boolean" } } as const;
  const { values } = parseArgs({ options });
  const kinds = values.kind ? [values.kind] : ["cmd", "spawns", "walk", "mix", "stream"];
  const isKnown = kinds.every((kind) => ["stream", "cmd", "walk", "spawns", "mix"].includes(kind));
  if (!isKnown) throw new Error(`--kind must be stream, cmd, walk, spawns or mix, got "${values.kind}"`);
  const base = { n: Number(values.n ?? 6), tabs: Number(values.tabs ?? 1), secs: Number(values.secs ?? 15), small: values.small ?? false, sync: values.sync as Scenario["sync"] };
  const scenarios: Scenario[] = [{ ...base, kind: "none", n: 0 }, ...kinds.map((kind) => ({ ...base, kind: kind as Scenario["kind"] }))];
  if (!values.kind) scenarios.push({ ...base, kind: "stream", tabs: 4 });

  // Paired: each scenario runs on the other commit, then on this one, back to back at the same load.
  const ref = values.ref ? checkoutRef(values.ref) : undefined;
  // A signal skips finally blocks but not exit handlers: they stop the current
  // desk and remove the worktree, which would otherwise stay in .git/worktrees.
  process.on("exit", () => ref?.remove());
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1));
  const runs: Run[] = [];
  const head = { label: "head" as const, src: undefined };
  for (const scenario of scenarios) {
    for (let i = 0; i < Number(values.repeat ?? 1); i++) {
      const sides = ref ? [{ label: "ref" as const, src: ref.src }, head] : [head];
      for (const side of sides) {
        const load = loadavg()[0]!;
        const run = { ...(await runScenario({ ...scenario, src: side.src })), label: side.label, load };
        runs.push(run);
        console.log(`${run.label} ${run.kind} x${run.n} tabs=${run.tabs} load ${load.toFixed(1)}: turn p50 ${run.turn.p50.toFixed(0)} p99 ${run.turn.p99.toFixed(0)} ms | delay p99 ${run.delay.p99.toFixed(1)} max ${run.delay.max.toFixed(0)} ms | frame p99 ${run.frameDelay.p99.toFixed(1)} ms | heavy turns ${run.heavyTurns.join(",")}`);
      }
    }
  }

  const commit = git("rev-parse", "--short", "HEAD");
  const out = values.out ?? join(repo, "bench/results", `isolation-${new Date().toISOString().slice(0, 10)}-${commit}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify({ commit, ref: values.ref, sync: values.sync, runs }, null, 2));
  console.log(`wrote ${out}`);
  if (!values.budget) process.exit(0);
  const misses = checkBudget(runs.filter((run) => run.label === "head"));
  for (const miss of misses) console.log(`over budget: ${miss}`);
  process.exit(misses.length === 0 ? 0 : 1);
}
