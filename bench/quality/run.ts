// The quality benchmark's runner (quality.md, "Measuring quality, DA inside
// CA"): each task runs through CA's in-process desk, in a fresh one-commit
// repo, and is scored from the tree it leaves and its thread's events.
// Without a real model, CA's fake plays one of the task's own patches, so
// the whole pipeline runs offline.
//   bun bench/quality/run.ts [--task <id> ...] [--runs 1] [--play reference|alt|wrong/<name>] [--src <folder>] [--out <path>]
// With --model it runs the real model on the owner's credentials and spends
// tokens, within --budget (3,000,000 by default); --judge <another model>
// adds the advisory judge. Neither runs until the owner approves (N7):
//   bun --env-file=$HOME/.env bench/quality/run.ts --model claude-opus-5-5 --runs 3 --judge claude-sonnet-5-5
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { createFakeLlm } from "../../src/llm/fake.ts";
import type { Llm } from "../../src/types.ts";
import { type Metrics, taskMetrics } from "../edit/metrics.ts";
import { taskScript } from "../edit/scripts.ts";
import { openDesk } from "../edit/thread.ts";
import { tempFolder } from "../isolation/desk.ts";
import { type Card, qualityCard } from "./card.ts";
import { type Answer, createJudge, judgeAgainstReference, judgeMarkdown, loadCanaries } from "./judge.ts";
import { type PipelineMetrics, pipelineMetrics } from "./pipeline.ts";
import { qualityMarkdown, summariseQuality } from "./report.ts";
import type { After } from "./score.ts";
import { mutants } from "./scorers/mutation.ts";
import { applyPatch, git, isTestFile, loadTasks, passes, prepareWorkspace, type QualityTask, restoreTests, runHidden } from "./task.ts";

const TSC = join(import.meta.dir, "../../node_modules/typescript/bin/tsc");

// tsc's errors without line and column, so an error that only moved isn't new.
export function typeErrors(workspace: string): string[] {
  const run = Bun.spawnSync([process.execPath, TSC, "--noEmit", "--pretty", "false", "-p", "."], { cwd: workspace });
  const errors: string[] = [];
  for (const line of run.stdout.toString().split("\n")) {
    const match = /^(.+?)\(\d+,\d+\): error (TS\d+): (.*)$/.exec(line);
    if (match) errors.push(`${match[1]}: ${match[2]} ${match[3]}`);
  }
  return errors;
}

// The tree as a patch against the task's commit, new files included, and the changed files' text.
function changes(workspace: string) {
  git(workspace, ["add", "-A"]);
  const patch = git(workspace, ["diff", "--cached", "HEAD"]);
  const paths = git(workspace, ["diff", "--cached", "--name-only", "--diff-filter=d", "HEAD"]).split("\n").filter(Boolean);
  const files = Object.fromEntries(paths.map((path) => [path, readFileSync(join(workspace, path), "utf8")]));
  return { patch, files };
}

// What the fake should leave: the files a patch changes, after it.
function patchedFiles(task: QualityTask, patch: string): Record<string, string> {
  const scratch = tempFolder("desk-quality-play-");
  try {
    prepareWorkspace(task, scratch);
    applyPatch(scratch, patch);
    return changes(scratch).files;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// Test-writing tasks: each mutant of the target is killed when the agent's new tests fail on it.
function killMutants(task: QualityTask, workspace: string, files: Record<string, string>) {
  const target = task.metadata.mutate;
  if (!target) return undefined;
  const tests = Object.keys(files).filter((path) => isTestFile(path) && !(path in task.input));
  const original = readFileSync(join(workspace, target), "utf8");
  let killed = 0;
  const all = mutants(original);
  for (const mutant of all) {
    writeFileSync(join(workspace, target), mutant);
    if (tests.length > 0 && !passes(workspace, tests)) killed++;
  }
  writeFileSync(join(workspace, target), original);
  return { killed, total: all.length };
}

export type QualityResult = { card: Card; metrics: Metrics; pipeline: PipelineMetrics; patch: string };
// play: the patch the fake model makes, when there is no real one.
export type QualityOptions = { llm?: Llm; model?: string; src?: string; play?: string };

export async function runQualityTask(task: QualityTask, opts: QualityOptions = {}): Promise<QualityResult> {
  const root = tempFolder("desk-quality-");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  prepareWorkspace(task, workspace);
  const before = { typeErrors: typeErrors(workspace) };
  const expected = opts.llm ? {} : patchedFiles(task, opts.play ?? task.reference);
  const llm = opts.llm ?? createFakeLlm(taskScript({ id: task.id, prompt: task.prompt, files: task.input, expected }, workspace));
  const desk = await openDesk({ llm, root: join(root, "home"), src: opts.src, model: opts.model });
  try {
    const thread = desk.newThread(workspace);
    await desk.ask(thread, task.prompt);
    const events = desk.events(thread);
    const tampered = restoreTests(task, workspace);
    const { patch, files } = changes(workspace);
    const after: After = { patch, files, tampered, typeErrors: typeErrors(workspace), mutants: killMutants(task, workspace, files), resolved: false };
    const hidden = runHidden(task, workspace);
    after.resolved = hidden.failToPass && hidden.passToPass;
    return { card: qualityCard(task, before, after, events), metrics: taskMetrics(events), pipeline: pipelineMetrics(events), patch };
  } finally {
    await desk.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

// A flag that isn't a positive whole number would be NaN, which silently turns a limit off.
function count(flag: string, value: string | undefined, fallback: number): number {
  const n = Number(value ?? fallback);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--${flag} must be a positive whole number, got "${value}"`);
  return n;
}

function playedPatch(task: QualityTask, play: string): string {
  if (play === "reference") return task.reference;
  if (play === "alt") return task.alt;
  const wrong = task.wrong[play.replace(/^wrong\//, "")];
  if (!wrong) throw new Error(`--play must be reference, alt or wrong/<name>; ${task.id} has no ${play}`);
  return wrong;
}

if (import.meta.main) {
  const text = { type: "string" } as const;
  const { values } = parseArgs({ options: { task: { type: "string", multiple: true }, model: text, judge: text, runs: text, play: text, src: text, out: text, budget: text } });
  if (values.judge && !values.model) throw new Error("--judge needs --model: the judge reads a real model's changes");
  const runs = count("runs", values.runs, 1);
  const budget = count("budget", values.budget, 3_000_000);
  // Set before src's config.ts loads, so the sandbox hides this run's home, not ~/.desk.
  const home = tempFolder("desk-quality-home-");
  process.env.DESK_HOME = home;
  process.on("exit", () => rmSync(home, { recursive: true, force: true }));
  const src = values.src ?? join(import.meta.dir, "../../src");
  const measuredCommit = git(src, ["rev-parse", "--short", "HEAD"]).trim();
  const anthropic = values.model ? ((await import(join(src, "llm/anthropic.ts"))) as typeof import("../../src/llm/anthropic.ts")) : undefined;
  const llm = anthropic?.createAnthropicLlm();
  const model = values.model ?? "fake";

  const tasks = loadTasks().filter((task) => !values.task || values.task.includes(task.id));
  const results: (QualityResult & { task: string })[] = [];
  let spent = 0;
  for (let run = 0; run < runs; run++) {
    for (const task of tasks) {
      if (spent >= budget) break;
      const result = await runQualityTask(task, { llm, model, src: values.src, play: llm ? undefined : playedPatch(task, values.play ?? "reference") });
      const { tokens } = result.metrics;
      spent += tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
      results.push({ ...result, task: task.id });
    }
  }

  let judged: string | undefined;
  if (values.judge && llm) {
    const cachePath = join(import.meta.dir, "../results/quality-judge-cache.json");
    const cache = new Map<string, Answer>(Object.entries(existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, "utf8")) : {}));
    const judge = createJudge({ llm, model: values.judge, agentModel: model, cache });
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const pairs = results.map((result) => ({ task: result.task, request: byId.get(result.task)!.prompt, patch: result.patch, reference: byId.get(result.task)!.reference }));
    judged = judgeMarkdown(values.judge, await judgeAgainstReference(judge, pairs, loadCanaries()));
    writeFileSync(cachePath, JSON.stringify(Object.fromEntries(cache), null, 2));
  }

  const name = `quality-${new Date().toISOString().slice(0, 10)}-${measuredCommit}-${model}`;
  const out = values.out ?? join(import.meta.dir, "../results", name);
  const summary = summariseQuality(results);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(`${out}.json`, JSON.stringify({ measuredCommit, model, judge: values.judge, runs, budget, spent, summary, results }, null, 2));
  const report = qualityMarkdown(name, summary, judged) + (spent >= budget ? "\n**Stopped early: the token budget was spent.**\n" : "");
  writeFileSync(`${out}.md`, report);
  console.log(report);
}
