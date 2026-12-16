// The edit benchmark (docs/spec/editing.md, CA): each task runs in a fresh
// temp workspace and home, through desk's own reply loop, and is judged by
// comparing files. Every metric comes from the task's events. Results go to
// bench/results/ as JSON and a Markdown summary.
//   bun bench/edit/run.ts [--tasks omp-edit|desk-agentic|all] [--runs 1] [--attempts 2]
//     [--mistake line-numbers|unread|ambiguous] [--variant default|edit-only]
//     [--src <folder>] [--out <path without extension>]
// With --model <id> it runs the real model on the owner's credentials (it
// spends tokens), within --budget tokens (3,000,000 by default):
//   bun --env-file=$HOME/.env bench/edit/run.ts --model claude-opus-5-5 --runs 3
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { createFakeLlm } from "../../src/llm/fake.ts";
import type { Llm } from "../../src/types.ts";
import { tempFolder } from "../isolation/desk.ts";
import { agenticTasks } from "./agentic.ts";
import { type Metrics, taskMetrics } from "./metrics.ts";
import { markdown, summarise } from "./report.ts";
import { type Mistake, type Task, taskScript } from "./scripts.ts";
import { ompTasks } from "./tasks.ts";
import { openDesk } from "./thread.ts";
import { diffText, type Verdict, verifyWorkspace } from "./verify.ts";

// llm: a real model; without one, the fake plays the task's script.
// attempts: the first try plus retries that show the diff. tokensLeft: no
// retry starts once the task has used this many.
export type RunOptions = { llm?: Llm; model?: string; src?: string; tools?: string[]; mistake?: Mistake; attempts?: number; tokensLeft?: number };

// attempts holds each attempt's verdict; the last is the task's.
export type TaskResult = { task: string; mistake: Mistake; attempts: Verdict[]; files: Record<string, Verdict>; metrics: Metrics };

const tokensOf = (metrics: Metrics) => metrics.tokens.input + metrics.tokens.output + metrics.tokens.cacheRead + metrics.tokens.cacheWrite;

// What a failed attempt's retry says: each file's diff from what it holds to what was expected.
function retryPrompt(expected: Record<string, string>, workspace: string, files: Record<string, Verdict>): string {
  const diffs = Object.keys(files)
    .filter((path) => files[path] !== "match")
    .map((path) => diffText(path, readText(join(workspace, path)), expected[path]!));
  return `The files don't match the expected result yet. Change them so this diff no longer applies:\n\n\`\`\`diff\n${diffs.join("\n")}\n\`\`\``;
}

const readText = (abs: string) => (existsSync(abs) ? readFileSync(abs, "utf8") : "");

export async function runTask(task: Task, opts: RunOptions = {}): Promise<TaskResult> {
  const root = tempFolder("desk-edit-");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  for (const [path, text] of Object.entries(task.files)) {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    writeFileSync(join(workspace, path), text);
  }
  task.setup?.(workspace);
  const mistake = opts.mistake ?? "none";
  const llm = opts.llm ?? createFakeLlm(taskScript(task, workspace, mistake));
  const desk = await openDesk({ llm, root: join(root, "home"), src: opts.src, model: opts.model, tools: opts.tools });
  try {
    const thread = desk.newThread(workspace);
    const attempts: Verdict[] = [];
    let prompt = task.prompt;
    for (;;) {
      await desk.ask(thread, prompt);
      const { verdict, files } = verifyWorkspace(task.expected, workspace);
      attempts.push(verdict);
      const metrics = taskMetrics(desk.events(thread));
      const outOfAttempts = attempts.length >= (opts.attempts ?? 1);
      const outOfTokens = tokensOf(metrics) >= (opts.tokensLeft ?? Infinity);
      if (verdict === "match" || outOfAttempts || outOfTokens) return { task: task.id, mistake, attempts, files, metrics };
      prompt = retryPrompt(task.expected, workspace, files);
    }
  } finally {
    await desk.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

// Each run passes over every task once. The token budget covers the whole
// bench: once it is spent no task starts, and the report says so.
export async function runBench(tasks: Task[], opts: RunOptions & { runs?: number; budget?: number }) {
  const budget = opts.budget ?? 3_000_000;
  const results: TaskResult[] = [];
  let spent = 0;
  for (let run = 0; run < (opts.runs ?? 1); run++) {
    for (const task of tasks) {
      if (spent >= budget) return { results, stoppedByBudget: true };
      const result = await runTask(task, { ...opts, tokensLeft: budget - spent });
      spent += tokensOf(result.metrics);
      results.push(result);
    }
  }
  return { results, stoppedByBudget: false };
}

// A flag that isn't a positive whole number would become NaN, and a NaN
// budget or attempt limit is never reached, so it would silently turn the
// limit off.
function count(flag: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--${flag} must be a positive whole number, got "${value}"`);
  return n;
}

// Tool sets to pin. edit-only is omp's benchmark set, for a fair comparison.
const VARIANTS: Record<string, string[] | undefined> = { default: undefined, "edit-only": ["read_file", "edit_file", "write_file"] };

if (import.meta.main) {
  const text = { type: "string" } as const;
  const { values } = parseArgs({ options: { model: text, tasks: text, runs: text, attempts: text, variant: text, budget: text, src: text, mistake: text, out: text } });
  const variant = values.variant ?? "default";
  if (!(variant in VARIANTS)) throw new Error(`--variant must be one of ${Object.keys(VARIANTS).join(", ")}`);
  const sets: Record<string, () => Task[]> = { "omp-edit": ompTasks, "desk-agentic": () => agenticTasks };
  const names = values.tasks === "all" ? Object.keys(sets) : [values.tasks ?? "omp-edit"];
  if (!names.every((name) => name in sets)) throw new Error(`--tasks must be all or one of ${Object.keys(sets).join(", ")}`);
  const limits = { runs: count("runs", values.runs, 1), attempts: count("attempts", values.attempts, 2), budget: count("budget", values.budget, 3_000_000) };
  // Set before src's config.ts loads, so the sandbox hides this run's home, not ~/.desk.
  const home = tempFolder("desk-edit-home-");
  process.env.DESK_HOME = home;
  process.on("exit", () => rmSync(home, { recursive: true, force: true }));

  // The real model spends tokens: it runs only when --model names one, with the owner's credentials.
  const src = values.src ?? join(import.meta.dir, "../../src");
  // The commit of the desk being measured, which differs from the harness's own when --src is given.
  const measuredCommit = Bun.spawnSync(["git", "-C", src, "rev-parse", "--short", "HEAD"]).stdout.toString().trim();
  if (!measuredCommit) throw new Error("--src must be in a git checkout, so the result can name the commit it measured");
  const anthropic = values.model ? ((await import(join(src, "llm/anthropic.ts"))) as typeof import("../../src/llm/anthropic.ts")) : undefined;
  const model = values.model ?? "fake";
  const opts = { llm: anthropic?.createAnthropicLlm(), model, src: values.src, tools: VARIANTS[variant], mistake: values.mistake as Mistake | undefined };
  const { results, stoppedByBudget } = await runBench(names.flatMap((name) => sets[name]!()), { ...opts, ...limits });

  const commit = Bun.spawnSync(["git", "-C", import.meta.dir, "rev-parse", "--short", "HEAD"]).stdout.toString().trim();
  const name = `edit-${new Date().toISOString().slice(0, 10)}-${measuredCommit}-${model}-${variant}`;
  const out = values.out ?? join(import.meta.dir, "../results", name);
  const summary = summarise(results, model);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(`${out}.json`, JSON.stringify({ commit, measuredCommit, model, variant, tasks: names, src: values.src, ...limits, stoppedByBudget, summary, results }, null, 2));
  const report = markdown(name, summary, stoppedByBudget);
  writeFileSync(`${out}.md`, report);
  console.log(report);
  console.log(`wrote ${out}.json and .md`);
}
