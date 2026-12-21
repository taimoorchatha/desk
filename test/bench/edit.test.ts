import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agenticTasks } from "../../bench/edit/agentic.ts";
import { failureCategory, taskMetrics } from "../../bench/edit/metrics.ts";
import { markdown, summarise } from "../../bench/edit/report.ts";
import { runBench, runTask, type TaskResult } from "../../bench/edit/run.ts";
import { exactEdit, type Task, taskScript } from "../../bench/edit/scripts.ts";
import { openDesk } from "../../bench/edit/thread.ts";
import { ompTasks } from "../../bench/edit/tasks.ts";
import { compare, normalise, verifyWorkspace } from "../../bench/edit/verify.ts";
import { checkoutRef } from "../../bench/isolation/run.ts";
import { benchTools } from "../../bench/tools.ts";
import { benchTurn } from "../../bench/turn.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import type { DeskEvent, LlmRequest } from "../../src/types.ts";

const roots: string[] = [];
function tempRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "desk-edit-bench-")));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// An event as the log stores it, stamped `ms` milliseconds into the task.
function event(type: string, ms: number, data: unknown): DeskEvent {
  const at = `${String(1_700_000_000_000 + ms).padStart(13, "0")}-000000`;
  return { id: `${type}-${ms}`, origin: "n", originSeq: ms, thread: "t", type, v: 1, at, epoch: 0, data };
}
const usage = (input: number, output: number) => ({ input, output, cacheRead: 5, cacheWrite: 2 });
const call = (ms: number, callId: string, name: string, kind: string) => event("tool.started", ms, { executionId: "e", callId, name, input: {}, title: name, kind });
const ended = (ms: number, callId: string, status: string, output: string, took: number) => event("tool.ended", ms, { executionId: "e", callId, status, output, ms: took });

test("metrics from a hand-built log: turns, calls, edit success, failure categories, tokens, times", () => {
  const log = [
    event("execution.started", 0, { executionId: "e" }),
    event("msg.assistant", 100, { usage: usage(10, 3) }),
    call(101, "c1", "search", "search"),
    ended(150, "c1", "completed", "a.ts:1: x", 40),
    call(151, "c2", "read_file", "read"),
    ended(160, "c2", "completed", "1\tx", 5),
    event("msg.assistant", 300, { usage: usage(20, 4) }),
    call(301, "c3", "edit_file", "edit"),
    ended(310, "c3", "error", "old_text was not found in a.ts. 0 lines match a line of it when surrounding whitespace is ignored.", 5),
    call(311, "c4", "edit_file", "edit"),
    ended(320, "c4", "error", "a.ts: read it first, it changed since you saw it", 5),
    call(321, "c5", "read_file", "read"),
    ended(330, "c5", "completed", "1\tx", 5),
    event("msg.assistant", 500, { usage: usage(30, 5) }),
    call(501, "c6", "edit_file", "edit"),
    ended(520, "c6", "completed", "Edited a.ts: replaced 1 occurrence(s)", 10),
    event("msg.assistant", 600, { usage: usage(40, 6) }),
    event("execution.ended", 610, { executionId: "e", outcome: "done" }),
  ];
  const m = taskMetrics(log);
  expect(m.turns).toBe(4);
  expect(m.calls).toEqual({ search: 1, read_file: 2, edit_file: 3 });
  expect(m.callsBeforeFirstEdit).toBe(2);
  expect([m.editCalls, m.editsCompleted]).toEqual([3, 1]);
  expect(m.failures).toEqual({ not_found: 1, stale: 1 });
  expect(m.tokens).toEqual({ input: 100, output: 18, cacheRead: 20, cacheWrite: 8 });
  expect([m.wallMs, m.toolMs, m.modelMs]).toEqual([610, 70, 540]);
  expect(m.charsToModel).toBe(log.filter((e) => e.type === "tool.ended").reduce((sum, e) => sum + (e.data as { output: string }).output.length, 0));
});

test("normalising ignores CRLF, trailing spaces and runs of blank lines, but not indentation", () => {
  expect(normalise("a  \r\n\r\n\r\n\r\nb\t\r\n")).toBe("a\n\nb");
  expect(normalise("\n\nx\n")).toBe("x");
  expect(compare("if (a) {\n  b();\n}\n", "if (a) {\nb();\n}\n")).toBe("format-only");
  expect(compare("if (a) {\n  b();\n\n}\n", "if (a) {  \r\n  b();\r\n\r\n\r\n}")).toBe("match");
});

test("a file that matches only without whitespace is a format-only difference, not a success", () => {
  expect(compare("const a = [1, 2];\n", "const a=[1,2];\n")).toBe("format-only");
  expect(compare("const a = 1;\n", "const a = 2;\n")).toBe("differs");
  const workspace = tempRoot();
  writeFileSync(join(workspace, "a.ts"), "f(x,y)\n");
  writeFileSync(join(workspace, "b.ts"), "ok\n");
  expect(verifyWorkspace({ "b.ts": "ok" }, workspace).verdict).toBe("match");
  expect(verifyWorkspace({ "a.ts": "f(x, y)", "b.ts": "ok" }, workspace)).toEqual({ verdict: "format-only", files: { "a.ts": "format-only", "b.ts": "match" } });
  expect(verifyWorkspace({ "a.ts": "f(x, y)", "c.ts": "" }, workspace).verdict).toBe("missing");
});

test("a task runs through desk's own reply loop, and its log gives the metrics", async () => {
  const root = tempRoot();
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "a.txt"), "one\ntwo\n");
  const llm = createFakeLlm([
    { text: "", toolCalls: [{ name: "read_file", input: { path: "a.txt" } }] },
    { text: "", toolCalls: [{ name: "edit_file", input: { path: "a.txt", old_text: "two", new_text: "three" } }] },
    { text: "Done." },
  ]);
  const desk = await openDesk({ llm, root: join(root, "home") });
  try {
    const thread = desk.newThread(workspace);
    await desk.ask(thread, "change two to three");
    expect(readFileSync(join(workspace, "a.txt"), "utf8")).toBe("one\nthree\n");
    const m = taskMetrics(desk.events(thread));
    expect([m.turns, m.editCalls, m.editsCompleted, m.callsBeforeFirstEdit]).toEqual([3, 1, 1, 1]);
    expect(m.wallMs).toBeGreaterThanOrEqual(m.toolMs);
  } finally {
    await desk.stop();
  }
});

// One duplicated line changes: without context its old_text matches twice.
const dupTask: Task = {
  id: "dup",
  prompt: "Change the second `go();` to `stop();`.",
  files: { "src/a.ts": "start();\ngo();\ngo();\nend();\n" },
  expected: { "src/a.ts": "start();\ngo();\nstop();\nend();\n" },
};

test("the fake reads, makes the smallest exact edit, and is done in three turns", async () => {
  const root = tempRoot();
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, "src"), { recursive: true });
  writeFileSync(join(workspace, "src/a.ts"), dupTask.files["src/a.ts"]!);
  const desk = await openDesk({ llm: createFakeLlm(taskScript(dupTask, workspace)), root: join(root, "home") });
  try {
    const thread = desk.newThread(workspace);
    await desk.ask(thread, dupTask.prompt);
    expect(readFileSync(join(workspace, "src/a.ts"), "utf8")).toBe(dupTask.expected["src/a.ts"]!);
    const m = taskMetrics(desk.events(thread));
    expect([m.turns, m.editCalls, m.editsCompleted]).toEqual([3, 1, 1]);
    expect(m.calls).toEqual({ read_file: 1, edit_file: 1 });
  } finally {
    await desk.stop();
  }
});

test("each mistake is refused, and following the hint recovers in one more read and edit", async () => {
  const expected = { unread: ["stale", 4], ambiguous: ["ambiguous", 5] } as const;
  for (const [mistake, [category, turns]] of Object.entries(expected)) {
    const result = await runTask(dupTask, { mistake: mistake as keyof typeof expected });
    expect(result.attempts).toEqual(["match"]);
    expect(result.metrics.failures).toEqual({ [category]: 1 });
    expect([result.metrics.turns, result.metrics.editCalls, result.metrics.editsCompleted]).toEqual([turns, 2, 1]);
  }
  // Pasted read_file numbers that check out are removed, so that edit lands at once.
  const numbered = await runTask(dupTask, { mistake: "line-numbers" });
  expect(numbered.metrics.failures).toEqual({});
  expect([numbered.metrics.turns, numbered.metrics.editCalls, numbered.metrics.editsCompleted]).toEqual([3, 1, 1]);
});

test("a failed attempt's retry prompt carries the diff from the file to the expected text", async () => {
  const read = { text: "", toolCalls: [{ name: "read_file", input: { path: "src/a.ts" } }] };
  const edit = (old_text: string, new_text: string) => ({ text: "", toolCalls: [{ name: "edit_file", input: { path: "src/a.ts", old_text, new_text } }] });
  const script = [read, edit("go();\nend", "halt();\nend"), { text: "Done." }, read, edit("halt();", "stop();"), { text: "Done." }];
  const requests: LlmRequest[] = [];
  const llm = createFakeLlm((req) => script[requests.push(req) - 1]!);
  const result = await runTask(dupTask, { llm, attempts: 2 });
  expect(result.attempts).toEqual(["differs", "match"]);
  const diff = "--- src/a.ts (now)\n+++ src/a.ts (expected)\n@@ line 1 @@\n start();\n go();\n-halt();\n+stop();\n end();";
  expect(JSON.stringify(requests[3]!.messages.at(-1))).toContain(JSON.stringify(diff).slice(1, -1));

  const spent = await runTask(dupTask, { llm: createFakeLlm(script.slice(0, 3)), attempts: 2, tokensLeft: 1 });
  expect(spent.attempts).toEqual(["differs"]);
});

test("the exact edit widens its context until old_text matches once", () => {
  const current = "p\na\nx\nb\nq\na\nx\nb";
  const edit = exactEdit("f", current, current.replace(/x\nb$/, "y\nb"));
  expect(edit).toEqual({ path: "f", old_text: "q\na\nx\nb", new_text: "q\na\ny\nb" });
  expect(exactEdit("f", "a\nb\n", "a\nc\n", "line-numbers").old_text).toBe("1\ta\n2\tb\n3\t");
});

test("the 40 omp fixtures load whole, and the fake solves a multi-edit one in one shot", async () => {
  const tasks = ompTasks();
  expect(tasks).toHaveLength(40);
  for (const task of tasks) {
    expect(Object.keys(task.files)).toEqual(Object.keys(task.expected));
    expect(task.prompt).toStartWith("# ");
  }
  const groups = new Set(tasks.map((task) => task.id.split("-")[0]));
  expect([...groups].sort()).toEqual(["access", "call", "duplicate", "identifier", "literal", "multi", "operator", "structural"]);
  const multi = tasks.find((task) => task.id === "multi-composite-multi-edit-002")!;
  const result = await runTask(multi);
  expect(result.attempts).toEqual(["match"]);
  expect(result.metrics.editsCompleted).toBe(1);
});

test("the token budget stops a run at the limit, and the run says so", async () => {
  const tasks = ["a", "b", "c"].map((id) => ({ ...dupTask, id }));
  // Each task costs the fake 33 tokens: 3 calls of 10 input, and 3 output chunks.
  const stopped = await runBench(tasks, { budget: 50 });
  expect(stopped.results.map((result) => result.task)).toEqual(["a", "b"]);
  expect(stopped.stoppedByBudget).toBe(true);
  const whole = await runBench(tasks.slice(0, 2), { runs: 2 });
  expect([whole.results.length, whole.stoppedByBudget]).toEqual([4, false]);
});

// A task run as runTask reports it, with the metrics that matter here.
function result(task: string, attempts: TaskResult["attempts"], turns: number, cacheRead = 0): TaskResult {
  const m = taskMetrics([]);
  Object.assign(m, { turns, editCalls: 2, editsCompleted: 1, failures: { not_found: 1 }, tokens: { input: 100, output: 10, cacheRead, cacheWrite: 8 } });
  return { task, mistake: "none", attempts, files: {}, metrics: m };
}

test("the summary counts one-shot, after-retry, best-of-N and flaky tasks, and prices cache reads by model", () => {
  const results = [result("a", ["match"], 3), result("a", ["differs", "match"], 6), result("b", ["differs", "differs"], 9, 1000), result("b", ["match"], 4), result("c", ["format-only"], 5)];
  const summary = summarise(results, "claude-opus-5-5");
  expect([summary.runs, summary.tasks, summary.oneShot, summary.solved]).toEqual([5, 3, 0.4, 0.6]);
  expect([summary.bestOfN, summary.formatOnly, summary.flaky]).toEqual([2 / 3, 1, ["b"]]);
  expect([summary.turns, summary.editCallSuccess, summary.failures]).toEqual([{ p50: 5, p90: 9 }, 0.5, { not_found: 5 }]);
  expect(summary.billedInput).toBe(500 + 1.25 * 40 + 0.05 * 1000);
  expect(summarise(results, "claude-haiku-5-5").billedInput).toBe(500 + 1.25 * 40 + 0.1 * 1000);
  expect(markdown("t", summary, true)).toContain("| One-shot success | 40.0% |");
  expect(markdown("t", summary, true)).toContain("Stopped early: the token budget was spent.");
});

test("the CLI writes JSON and Markdown results, and stops at the budget", () => {
  const out = join(tempRoot(), "result");
  const bench = (...args: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "../../bench/edit/run.ts"), ...args], { stderr: "pipe", stdout: "pipe" });
  const run = bench("--tasks", "omp-edit", "--budget", "50", "--variant", "edit-only", "--out", out);
  expect(run.exitCode).toBe(0);
  const saved = JSON.parse(readFileSync(`${out}.json`, "utf8"));
  expect([saved.model, saved.variant, saved.results.length, saved.stoppedByBudget]).toEqual(["fake", "edit-only", 2, true]);
  expect(readFileSync(`${out}.md`, "utf8")).toContain("| Success after retries | 100.0% |");
  expect(bench("--variant", "no-such").stderr.toString()).toContain("--variant must be one of default, edit-only");
}, 30_000);

test("the CLI refuses a budget, run or attempt count that isn't a positive whole number", () => {
  const out = join(tempRoot(), "result");
  const bench = (...args: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "../../bench/edit/run.ts"), "--tasks", "desk-agentic", "--out", out, ...args], { stderr: "pipe", stdout: "pipe" });
  const budget = bench("--budget", "50k");
  expect(budget.exitCode).not.toBe(0);
  expect(budget.stderr.toString()).toContain('--budget must be a positive whole number, got "50k"');
  expect(bench("--attempts", "x").stderr.toString()).toContain("--attempts must be a positive whole number");
  expect(bench("--runs", "0").stderr.toString()).toContain("--runs must be a positive whole number");
}, 60_000);

// A baseline run on another commit and the after-run on this one must not
// share a result name, and each must say which commit it measured.
test("each CLI names its result by the commit --src measured, beside the harness's own", () => {
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args]).stdout.toString().trim();
  const harness = git("rev-parse", "--short", "HEAD");
  // The measured commit is made here, with HEAD's files, because a checkout
  // may have no HEAD~1: CI's has one commit, and so does the test box's. The
  // identity is given because a runner has none set.
  const identity = ["-c", "user.name=desk test", "-c", "user.email=test@example.invalid"];
  const measuredSha = git(...identity, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "the commit --src measures");
  const measured = git("rev-parse", "--short", measuredSha);
  const ref = checkoutRef(measuredSha);
  const out = tempRoot();
  const cli = (file: string, ...args: string[]) => {
    const run = Bun.spawnSync(["bun", join(import.meta.dir, "../../bench", file), "--src", ref.src, ...args], { stderr: "pipe", stdout: "pipe" });
    expect(run.exitCode).toBe(0);
  };
  try {
    cli("edit/run.ts", "--budget", "50", "--out", join(out, "edit"));
    cli("tools.ts", "--runs", "1", "--out", join(out, "tools.json"));
    cli("turn.ts", "--events", "40", "--turns", "1", "--out", join(out, "turn.json"));
    for (const file of ["edit.json", "tools.json", "turn.json"]) {
      const saved = JSON.parse(readFileSync(join(out, file), "utf8"));
      expect([saved.commit, saved.measuredCommit]).toEqual([harness, measured]);
    }
    const date = new Date().toISOString().slice(0, 10);
    expect(readFileSync(join(out, "edit.md"), "utf8")).toContain(`edit-${date}-${measured}-fake-default`);
  } finally {
    ref.remove();
  }
  const notGit = Bun.spawnSync(["bun", join(import.meta.dir, "../../bench/tools.ts"), "--src", out], { stderr: "pipe" });
  expect(notGit.stderr.toString()).toContain("--src must be in a git checkout");
}, 90_000);

test("a variant pins only its tools in the thread", async () => {
  const root = tempRoot();
  const desk = await openDesk({ llm: createFakeLlm([]), root, tools: ["read_file", "edit_file", "write_file"] });
  try {
    const created = desk.events(desk.newThread(root))[0]!.data as { tools: { name: string }[] };
    expect(created.tools.map((tool) => tool.name)).toEqual(["edit_file", "read_file", "write_file"]);
  } finally {
    await desk.stop();
  }
});

// The smoke run that keeps the harness from rotting: three desk-agentic tasks
// on the fake, one of them with a command in the sandbox and one with a mistake.
test("three desk-agentic tasks pass on the fake, recovering from a refusal", async () => {
  const savedHome = process.env.HOME;
  process.env.HOME = tempRoot();
  try {
    const pick = (id: string) => agenticTasks.find((task) => task.id === id)!;
    expect(agenticTasks).toHaveLength(12);
    const crlf = await runTask(pick("crlf-file"));
    expect([crlf.attempts, crlf.metrics.turns]).toEqual([["match"], 3]);
    // The fake reads again after the command changed the file, as the hint asks.
    const command = await runTask(pick("after-command"));
    expect([command.attempts, command.metrics.calls]).toEqual([["match"], { read_file: 2, run_command: 1, edit_file: 1 }]);
    const twin = await runTask(pick("one-of-two-blocks"), { mistake: "ambiguous" });
    expect([twin.attempts, twin.metrics.failures, twin.metrics.turns]).toEqual([["match"], { ambiguous: 1 }, 5]);
  } finally {
    process.env.HOME = savedHome;
  }
}, 20_000);

test("the tool microbench times every case, each call succeeding, with the stall beside it", async () => {
  const savedHome = process.env.HOME;
  process.env.HOME = tempRoot();
  try {
    const results = await benchTools({ runs: 2 });
    const cases = ["read_file 300 lines", "edit_file 200 lines", "search desk repo", "list_files **/*.ts", "run_command echo hi", "bare sandboxed spawn"];
    expect(Object.keys(results)).toEqual(cases);
    for (const result of Object.values(results)) {
      expect(result.p50).toBeGreaterThan(0);
      expect(result.p90).toBeGreaterThanOrEqual(result.p50);
      expect(result.stallMs).toBeGreaterThanOrEqual(0);
    }
  } finally {
    process.env.HOME = savedHome;
  }
}, 20_000);

test("the typical turn makes its 10 calls in a long thread, here and on another commit's src", async () => {
  const savedHome = process.env.HOME;
  process.env.HOME = tempRoot();
  const ref = checkoutRef("HEAD");
  try {
    const here = await benchTurn({ events: 400, turns: 2 });
    expect(here.runs).toHaveLength(2);
    for (const run of here.runs) {
      expect({ outcome: run.end.outcome, error: run.end.error ?? "" }).toEqual({ outcome: "done", error: "" });
      expect(run.statuses).toEqual(Array(10).fill("completed"));
      expect(run.wallMs).toBeGreaterThan(run.toolMs);
      expect(run.postMs).toBeGreaterThan(0);
    }
    const there = (await benchTurn({ events: 40, turns: 1, src: ref.src })).runs[0]!;
    // The outcome first: the macOS runner has twice ended this turn with no
    // calls, and the count alone didn't say why.
    expect({ outcome: there.end.outcome, error: there.end.error ?? "" }).toEqual({ outcome: "done", error: "" });
    expect(there.statuses).toHaveLength(10);
    expect((await runTask(dupTask, { src: ref.src })).attempts).toEqual(["match"]);
  } finally {
    ref.remove();
    process.env.HOME = savedHome;
  }
}, 30_000);

// A fast machine can write the history and the owner's message in one
// millisecond. Frozen, the wall clock always does, and the turn must still
// come after the history it follows, or it ends with no calls.
test("the typical turn follows its history even when both share one millisecond", async () => {
  const savedHome = process.env.HOME;
  process.env.HOME = tempRoot();
  const frozen = spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    const run = (await benchTurn({ events: 40, turns: 1 })).runs[0]!;
    expect({ outcome: run.end.outcome, error: run.end.error ?? "" }).toEqual({ outcome: "done", error: "" });
    expect(run.statuses).toEqual(Array(10).fill("completed"));
  } finally {
    frozen.mockRestore();
    process.env.HOME = savedHome;
  }
}, 20_000);

test("stale refusals count as stale, the shown change and a third repeat included", () => {
  const repeat = " This is the third identical refused edit in a row: stop and re-read the file.";
  const readFirst = "f.ts: read it first, it changed since you saw it";
  const shown = "notes.txt changed since you read it, so this change was not made. Lines 3-3 now read (new, after line 2):\n3\tx\nThe rest is as you saw it.";
  for (const output of [readFirst, readFirst + repeat, shown, shown + repeat]) expect(failureCategory(output)).toBe("stale");
});
