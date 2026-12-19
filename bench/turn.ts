// The profile's typical turn (editing.md, "tools"): an instant scripted model
// makes 10 steps (4 read_file, 2 search, 1 list_files, 2 edit_file, 1
// run_command) in a thread that already holds 2,000 or 20,000 events. With
// the model taking no time, the turn's wall time is desk's own; less the
// tools' time, it is the loop's. Runs on HA's in-process bench desk.
//   bun bench/turn.ts [--events 2000,20000] [--turns 3] [--src <folder>] [--out <file>]
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import type { FakeTurn } from "../src/llm/fake.ts";
import { buildDesk, stepsThisTurn, tempFolder } from "./isolation/desk.ts";

const repo = join(import.meta.dir, "..");
const files = ["a.ts", "b.ts", "c.ts", "d.ts"];
const call = (name: string, input: unknown): FakeTurn => ({ text: "", toolCalls: [{ name, input }] });
// Each edit flips a marker, so every turn's edits find their old text.
const flip = (turn: number, path: string) => (turn % 2 === 0 ? { path, old_text: "'A'", new_text: "'B'" } : { path, old_text: "'B'", new_text: "'A'" });

// A turn's steps, by the number of the owner's message it answers.
function steps(turn: number): FakeTurn[] {
  const reads = files.map((path) => call("read_file", { path }));
  const searches = [call("search", { pattern: "marker" }), call("search", { pattern: "export" })];
  const edits = [call("edit_file", flip(turn, "a.ts")), call("edit_file", flip(turn, "b.ts"))];
  return [...reads, ...searches, call("list_files", { pattern: "**/*.ts" }), ...edits, call("run_command", { command: "echo hi" })];
}

export async function benchTurn(opts: { events: number; turns?: number; src?: string }) {
  const root = tempFolder("desk-turn-");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const filler = Array.from({ length: 40 }, (_, i) => `export const v${i} = ${i};\n`).join("");
  for (const path of files) writeFileSync(join(workspace, path), `export const marker = 'A';\n${filler}`);
  // The measured src's appendEvent: its projections must match the tables its
  // own migrations made, which can differ from this harness's.
  const { appendEvent } = (await import(join(opts.src ?? join(repo, "src"), "store/events.ts"))) as typeof import("../src/store/events.ts");
  let turn = 0;
  const desk = await buildDesk({ src: opts.src, root, script: (req) => steps(turn)[stepsThisTurn(req)] ?? { text: "Done." } });
  try {
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`http://${desk.host}${path}`, { method: "POST", headers: { ...desk.headers, "content-type": "application/json" }, body: JSON.stringify(body) });
      return (await res.json()) as { id: string };
    };
    const thread = (await post("/api/threads", { workspace })).id;
    // History as a long chat leaves it: owner message, execution, answer.
    // Stamped by the desk's own clock: a second clock in the same millisecond
    // could stamp the history after the owner's next message, which then
    // sorts before it and the turn ends unanswered.
    const clock = desk.clock;
    const history = desk.db.transaction(() => {
      for (let n = 0; n < opts.events / 4; n++) {
        const executionId = `old-${n}`;
        const answer = { executionId, model: "fake", content: [{ type: "text", text: `Answer ${n}. `.repeat(30) }], stopReason: "end_turn", usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 } };
        appendEvent(desk.db, "bench", clock, { thread, type: "msg.user", data: { text: `Question ${n}. `.repeat(15), clientId: `old-${n}` } });
        appendEvent(desk.db, "bench", clock, { thread, type: "execution.started", data: { executionId } });
        appendEvent(desk.db, "bench", clock, { thread, type: "msg.assistant", data: answer });
        appendEvent(desk.db, "bench", clock, { thread, type: "execution.ended", data: { executionId, outcome: "done" } });
      }
    });
    history();

    const runs = [];
    for (turn = 0; turn < (opts.turns ?? 3); turn++) {
      const ended = Promise.withResolvers<{ outcome: string; error?: string }>();
      let toolMs = 0;
      const statuses: string[] = [];
      const off = desk.bus.subscribe((frame) => {
        if (frame.type !== "event") return;
        if (frame.event.type === "tool.ended") {
          const data = frame.event.data as { ms: number; status: string };
          toolMs += data.ms;
          statuses.push(data.status);
        }
        if (frame.event.type === "execution.ended") ended.resolve(frame.event.data as { outcome: string; error?: string });
      });
      desk.probe.reset();
      const started = performance.now();
      await post(`/api/threads/${thread}/messages`, { text: `turn ${turn}`, clientId: `turn-${turn}` });
      const postMs = performance.now() - started;
      // How the turn ended, so a turn that fails before its first call says why.
      const end = await ended.promise;
      const wallMs = performance.now() - started;
      off();
      runs.push({ postMs, wallMs, toolMs, loopMs: wallMs - toolMs, stallMs: desk.probe.summary().max, statuses, end });
    }
    return { events: opts.events, runs };
  } finally {
    await desk.stop();
  }
}

if (import.meta.main) {
  const text = { type: "string" } as const;
  const { values } = parseArgs({ options: { events: text, turns: text, src: text, out: text } });
  // The commit of the desk being measured, which differs from the harness's own when --src is given.
  const measuredCommit = Bun.spawnSync(["git", "-C", values.src ?? repo, "rev-parse", "--short", "HEAD"]).stdout.toString().trim();
  if (!measuredCommit) throw new Error("--src must be in a git checkout, so the result can name the commit it measured");
  // Set before src's config.ts loads, so the sandbox hides this run's home, not ~/.desk.
  const home = tempFolder("desk-turn-home-");
  process.env.DESK_HOME = home;
  const sizes = (values.events ?? "2000,20000").split(",").map(Number);
  const results = [];
  for (const events of sizes) {
    const result = await benchTurn({ events, turns: Number(values.turns ?? 3), src: values.src });
    results.push(result);
    for (const run of result.runs) console.log(`${events} events: POST ${run.postMs.toFixed(1)} ms, turn ${run.wallMs.toFixed(0)} ms (tools ${run.toolMs} ms, loop ${run.loopMs.toFixed(0)} ms), stall ${run.stallMs.toFixed(0)} ms`);
  }
  rmSync(home, { recursive: true, force: true });
  const commit = Bun.spawnSync(["git", "-C", repo, "rev-parse", "--short", "HEAD"]).stdout.toString().trim();
  const out = values.out ?? join(repo, "bench/results", `turn-${new Date().toISOString().slice(0, 10)}-${measuredCommit}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify({ commit, measuredCommit, src: values.src, results }, null, 2));
  console.log(`wrote ${out}`);
  // The sandbox's exit handler and the desk's timers would otherwise keep it alive.
  process.exit(0);
}
