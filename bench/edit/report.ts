// A run's numbers over its task set: success per task across runs (one-shot,
// after retries, best-of-N, flaky), then the metrics summed or as percentiles.
import { percentile } from "../isolation/probe.ts";
import type { TaskResult } from "./run.ts";

// What a cache read costs, as a share of an input token (M5a's prompt-caching notes).
export function cacheReadPrice(model: string): number {
  return /opus-5-5|sonnet-5-5/.test(model) ? 0.05 : 0.1;
}

export function summarise(results: TaskResult[], model: string) {
  const byTask = new Map<string, TaskResult[]>();
  for (const result of results) byTask.set(result.task, [...(byTask.get(result.task) ?? []), result]);
  const solved = (result: TaskResult) => result.attempts.at(-1) === "match";
  const share = (count: number, of: number) => (of === 0 ? 0 : count / of);
  const flaky = [...byTask].filter(([, runs]) => runs.some(solved) && !runs.every(solved)).map(([task]) => task);

  const turns = results.map((result) => result.metrics.turns).sort((a, b) => a - b);
  const wallMs = results.map((result) => result.metrics.wallMs).sort((a, b) => a - b);
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const failures: Record<string, number> = {};
  let editCalls = 0;
  let editsCompleted = 0;
  for (const { metrics } of results) {
    for (const key of Object.keys(tokens) as (keyof typeof tokens)[]) tokens[key] += metrics.tokens[key];
    for (const [category, count] of Object.entries(metrics.failures)) failures[category] = (failures[category] ?? 0) + count;
    editCalls += metrics.editCalls;
    editsCompleted += metrics.editsCompleted;
  }
  return {
    runs: results.length,
    tasks: byTask.size,
    oneShot: share(results.filter((result) => result.attempts[0] === "match").length, results.length),
    solved: share(results.filter(solved).length, results.length),
    bestOfN: share([...byTask.values()].filter((runs) => runs.some(solved)).length, byTask.size),
    formatOnly: results.filter((result) => result.attempts.at(-1) === "format-only").length,
    flaky,
    turns: { p50: percentile(turns, 50), p90: percentile(turns, 90) },
    editCallSuccess: share(editsCompleted, editCalls),
    failures,
    tokens,
    billedInput: tokens.input + 1.25 * tokens.cacheWrite + cacheReadPrice(model) * tokens.cacheRead,
    wallMs: { p50: percentile(wallMs, 50), p90: percentile(wallMs, 90) },
  };
}

export type Summary = ReturnType<typeof summarise>;

export function markdown(title: string, summary: Summary, stoppedByBudget: boolean): string {
  const pct = (share: number) => `${(100 * share).toFixed(1)}%`;
  const rows: [string, string][] = [
    ["Task runs (tasks)", `${summary.runs} (${summary.tasks})`],
    ["One-shot success", pct(summary.oneShot)],
    ["Success after retries", pct(summary.solved)],
    ["Best-of-N", pct(summary.bestOfN)],
    ["Format-only differences", String(summary.formatOnly)],
    ["Flaky tasks", summary.flaky.join(", ") || "none"],
    ["Turns p50 / p90", `${summary.turns.p50} / ${summary.turns.p90}`],
    ["Edit-call success", pct(summary.editCallSuccess)],
    ["Failures", Object.entries(summary.failures).map(([category, count]) => `${category} ${count}`).join(", ") || "none"],
    ["Tokens in / out / cache read / cache write", `${summary.tokens.input} / ${summary.tokens.output} / ${summary.tokens.cacheRead} / ${summary.tokens.cacheWrite}`],
    ["Billed input", summary.billedInput.toFixed(0)],
    ["Wall ms p50 / p90", `${summary.wallMs.p50} / ${summary.wallMs.p90}`],
  ];
  const stopped = stoppedByBudget ? "\n**Stopped early: the token budget was spent.**\n" : "";
  return `# ${title}\n${stopped}\n| Metric | Value |\n|---|---|\n${rows.map(([name, value]) => `| ${name} | ${value} |`).join("\n")}\n`;
}
