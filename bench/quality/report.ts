// A variant's numbers over the task set, and a comparison of two variants
// (quality.md, "Variants and targets"). Every rate carries its task-resampled
// interval, and every comparison is reported twice: on the clean resolve
// rate, and on `resolved` alone, which the gate never sees.
//   bun bench/quality/report.ts <off.json> <balanced.json>
import { readFileSync } from "node:fs";
import { percentile } from "../isolation/probe.ts";
import type { QualityResult } from "./run.ts";
import { allRunsPass, describeDifference, type Interval, isClean, isMeasurable, isResolved, pairedDifference, perTaskRate, type TaskInterval, taskInterval } from "./stats.ts";

export function summariseQuality(results: QualityResult[]) {
  const cards = results.map((result) => result.card);
  const clean = perTaskRate(cards, isClean);
  const sizes = cards.map((card) => card.scores.find((score) => score.name === "size")?.value ?? 0).sort((a, b) => a - b);
  // Runs each scorer flagged; tampering shows under scope.
  const flaggedRuns: Record<string, number> = {};
  for (const score of cards.flatMap((card) => card.scores)) if (score.flag) flaggedRuns[score.name] = (flaggedRuns[score.name] ?? 0) + 1;
  const sum = (pick: (result: QualityResult) => number) => results.reduce((total, result) => total + pick(result), 0);
  return {
    runs: results.length,
    tasks: clean.size,
    clean: taskInterval([...clean.values()]),
    resolved: taskInterval([...perTaskRate(cards, isResolved).values()]),
    everyRunClean: allRunsPass(clean),
    sizeMedian: percentile(sizes, 50),
    flaggedRuns,
    gateRuns: sum((result) => result.pipeline.gateRuns),
    rounds: sum((result) => result.pipeline.rounds),
    qualityTokens: sum((result) => result.pipeline.qualityTokens),
    turnsMedian: percentile(results.map((result) => result.metrics.turns).sort((a, b) => a - b), 50),
  };
}

export type QualitySummary = ReturnType<typeof summariseQuality>;

const pct = (interval: Interval) => `${(100 * interval.value).toFixed(0)}% (95% interval ${(100 * interval.low).toFixed(0)} to ${(100 * interval.high).toFixed(0)})`;

export function qualityMarkdown(title: string, summary: QualitySummary, judge?: string): string {
  const rows: [string, string][] = [
    ["Task runs (tasks)", `${summary.runs} (${summary.tasks})`],
    ["Clean resolve rate", pct(summary.clean)],
    ["Resolved (hidden tests alone)", pct(summary.resolved)],
    ["Tasks clean on every run", `${(100 * summary.everyRunClean).toFixed(0)}%`],
    ["Diff size, median, against the reference", `${summary.sizeMedian}x`],
    ["Runs flagged, by scorer", Object.entries(summary.flaggedRuns).map(([name, count]) => `${name} ${count}`).join(", ") || "none"],
    ["Gate runs / rounds / quality tokens", `${summary.gateRuns} / ${summary.rounds} / ${summary.qualityTokens}`],
    ["Turns, median", String(summary.turnsMedian)],
  ];
  const judged = judge ? `\n## Judge (advisory)\n\n${judge}\n` : "";
  return `# ${title}\n\n| Measure | Value |\n|---|---|\n${rows.map(([name, value]) => `| ${name} | ${value} |`).join("\n")}\n${judged}`;
}

// b against a, paired by task. A gain in the clean rate alone is "cleaner, not more correct".
export function compareVariants(a: QualityResult[], b: QualityResult[]): string {
  const cardsOf = (results: QualityResult[]) => results.map((result) => result.card);
  const clean = pairedDifference(perTaskRate(cardsOf(a), isClean), perTaskRate(cardsOf(b), isClean));
  const resolved = pairedDifference(perTaskRate(cardsOf(a), isResolved), perTaskRate(cardsOf(b), isResolved));
  const isGain = (difference: TaskInterval) => isMeasurable(difference) && difference.low > 0;
  const lines = [`Clean resolve rate: ${describeDifference(clean)}`, `Resolved alone: ${describeDifference(resolved)}`];
  if (isGain(clean) && !isGain(resolved)) lines.push("Cleaner, not more correct.");
  return lines.join("\n");
}

if (import.meta.main) {
  const [a, b] = process.argv.slice(2);
  if (!a || !b) throw new Error("usage: bun bench/quality/report.ts <a.json> <b.json>");
  type Run = { measuredCommit: string; model: string; results: QualityResult[] };
  const [first, second] = [a, b].map((path): Run => JSON.parse(readFileSync(path, "utf8")));
  // Model behaviour drifts, so only runs of one desk commit and one model compare.
  const isComparable = first!.measuredCommit === second!.measuredCommit && first!.model === second!.model;
  if (!isComparable) throw new Error("compare runs of one desk commit and one model id, made in one session");
  console.log(compareVariants(first!.results, second!.results));
}
