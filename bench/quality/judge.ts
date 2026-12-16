// The judge (quality.md, "The judge"): advisory only, for what scorers can't
// see. It compares two diffs on one dimension at a time, in both orders, three
// samples each; a win counts only if it survives the swap. It never judges
// correctness and never touches the headline. A real model spends tokens, so
// only the owner starts one; tests use a canned model.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Llm } from "../../src/types.ts";
import { percentile } from "../isolation/probe.ts";
import { MIN_TASKS, taskInterval } from "./stats.ts";

export const DIMENSIONS = {
  naming: "Naming: do new names say what things are, in the words the surrounding code already uses?",
  fit: "Fit: does the change follow the surrounding code's patterns, rather than adding its own?",
  readability: "Readability: could a reader follow the change cold, holding little in mind at once?",
  "why-comments": "Comments: do new comments say why, accurately, and only where the code can't?",
};
export type Dimension = keyof typeof DIMENSIONS;

const SYSTEM = `You compare two changes to the same code on one quality. Judge only that quality, never whether the code works: tests decide that. Length is not a quality.
End with exactly one line: "Verdict: A", "Verdict: B", or "Verdict: unknown" when neither is better or you can't tell.`;

export type Answer = "A" | "B" | "unknown";
// x and y are the two sides as the caller names them, never shown to the judge.
export type Verdict = "x" | "y" | "tie" | "unknown";
export type PairVerdict = { dimension: Dimension; verdict: Verdict; xLines: number; yLines: number };

// Same text for the same change, whichever run or variant made it: no hashes, no line ending differences.
export function normaliseDiff(diff: string): string {
  const lines = diff.replace(/\r\n?/g, "\n").split("\n");
  return lines.filter((line) => !/^(index |similarity |dissimilarity )/.test(line)).map((line) => line.trimEnd()).join("\n").trim();
}

// The model's text is untrusted: anything but the exact last line is unknown.
function parseAnswer(text: string): Answer {
  const last = text.trim().split("\n").at(-1)!.trim();
  const match = /^Verdict: (A|B|unknown)$/.exec(last);
  return match ? (match[1] as Answer) : "unknown";
}

// Which side an answer picks, given which side was shown as A.
function sideOf(answer: Answer, shownFirst: Verdict, shownSecond: Verdict): Verdict {
  if (answer === "A") return shownFirst;
  if (answer === "B") return shownSecond;
  return "unknown";
}

function majority(answers: Answer[]): Answer {
  for (const answer of ["A", "B"] as const) if (answers.filter((a) => a === answer).length * 2 > answers.length) return answer;
  return "unknown";
}

export type JudgeOptions = { llm: Llm; model: string; agentModel: string; cache: Map<string, Answer>; samples?: number };

export function createJudge(opts: JudgeOptions) {
  // A model judging its own kind of output prefers it (quality.md question 8).
  if (opts.model === opts.agentModel) throw new Error(`the judge must be a different model from the agent's (${opts.model})`);

  async function ask(user: string, sample: number): Promise<Answer> {
    const key = createHash("sha256").update(`${opts.model}\n${sample}\n${SYSTEM}\n${user}`).digest("hex");
    const cached = opts.cache.get(key);
    if (cached) return cached;
    const request = { model: opts.model, effort: "medium" as const, system: SYSTEM, messages: [{ role: "user" as const, content: user }], tools: [], maxTokens: 4000 };
    const result = await opts.llm.stream(request, () => {}, new AbortController().signal);
    const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    const answer = parseAnswer(text);
    opts.cache.set(key, answer);
    return answer;
  }

  async function inOrder(request: string, dimension: Dimension, a: string, b: string): Promise<Answer> {
    const user = `${DIMENSIONS[dimension]}\n\nThe request was:\n${request}\n\nChange A:\n\`\`\`diff\n${a}\n\`\`\`\n\nChange B:\n\`\`\`diff\n${b}\n\`\`\``;
    const answers: Answer[] = [];
    for (let sample = 0; sample < (opts.samples ?? 3); sample++) answers.push(await ask(user, sample));
    return majority(answers);
  }

  async function compare(request: string, dimension: Dimension, xDiff: string, yDiff: string): Promise<PairVerdict> {
    const x = normaliseDiff(xDiff);
    const y = normaliseDiff(yDiff);
    const one = sideOf(await inOrder(request, dimension, x, y), "x", "y");
    const other = sideOf(await inOrder(request, dimension, y, x), "y", "x");
    const verdict: Verdict = one === other ? one : "tie";
    return { dimension, verdict, xLines: x.split("\n").length, yLines: y.split("\n").length };
  }

  return { compare };
}

export type Judge = ReturnType<typeof createJudge>;

// x's share of the decided pairs, a tie counting half. Unknown pairs are left
// out; undefined when nothing was decided.
export function winRate(verdicts: PairVerdict[]): number | undefined {
  const decided = verdicts.filter((pair) => pair.verdict !== "unknown");
  if (decided.length === 0) return undefined;
  const wins = decided.filter((pair) => pair.verdict === "x").length;
  const ties = decided.filter((pair) => pair.verdict === "tie").length;
  return (wins + ties / 2) / decided.length;
}

// x's win rate where its diff is longer, averaged with where it isn't, so
// verbosity can't buy a win.
export function lengthControlledWinRate(verdicts: PairVerdict[]): number | undefined {
  const longer = winRate(verdicts.filter((pair) => pair.xLines > pair.yLines));
  const notLonger = winRate(verdicts.filter((pair) => pair.xLines <= pair.yLines));
  const rates = [longer, notLonger].filter((rate) => rate !== undefined);
  return rates.length === 0 ? undefined : rates.reduce((sum, rate) => sum + rate, 0) / rates.length;
}

// Pairs with a known better side: the worse one is longer, confidently
// misleading, or better named around a bug. A dot-folder like the tasks.
export type Canary = { id: string; status: string; dimension: Dimension; request: string; why: string; better: string; worse: string };
export const CANARIES = join(import.meta.dir, ".canaries");

export function loadCanaries(root = CANARIES): Canary[] {
  const ids = [...new Bun.Glob("*/canary.json").scanSync({ cwd: root, dot: true })].map((path) => path.split("/")[0]!).sort();
  return ids.map((id) => {
    const read = (name: string) => readFileSync(join(root, id, name), "utf8");
    return { id, ...JSON.parse(read("canary.json")), better: read("better.patch"), worse: read("worse.patch") };
  });
}

// The canaries the judge didn't get right. Any at all voids the run's judge
// scores. A tie or an unknown fails too: a judge that can't tell a canary's
// sides apart, from position bias or abstaining, can't be trusted on runs.
export async function failedCanaries(judge: Judge, canaries: Canary[]): Promise<string[]> {
  const failed: string[] = [];
  for (const canary of canaries) {
    const pair = await judge.compare(canary.request, canary.dimension, canary.better, canary.worse);
    if (pair.verdict !== "x") failed.push(canary.id);
  }
  return failed;
}

// Each run's patch against the task's reference, on every dimension, unless
// a canary fails first: then the run's judge scores are void.
export async function judgeAgainstReference(judge: Judge, runs: { task: string; request: string; patch: string; reference: string }[], canaries: Canary[]) {
  const failed = await failedCanaries(judge, canaries);
  const verdicts: (PairVerdict & { task: string })[] = [];
  if (failed.length > 0) return { failedCanaries: failed, verdicts };
  for (const run of runs) {
    for (const dimension of Object.keys(DIMENSIONS) as Dimension[]) verdicts.push({ task: run.task, ...(await judge.compare(run.request, dimension, run.patch, run.reference)) });
  }
  return { failedCanaries: failed, verdicts };
}

// Tasks, not runs, are the independent unit (quality.md, "Noise"): each task's
// win rate is one number, and the interval comes from resampling tasks.
function taskWinRate(pairs: (PairVerdict & { task: string })[]) {
  const perTask: number[] = [];
  for (const task of new Set(pairs.map((pair) => pair.task))) {
    const rate = winRate(pairs.filter((pair) => pair.task === task));
    if (rate !== undefined) perTask.push(rate);
  }
  return perTask.length === 0 ? undefined : taskInterval(perTask);
}

export function judgeMarkdown(model: string, judged: Awaited<ReturnType<typeof judgeAgainstReference>>): string {
  if (judged.failedCanaries.length > 0) return `${model}: void, canaries failed: ${judged.failedCanaries.join(", ")}.`;
  const share = (value: number) => (100 * value).toFixed(0);
  const rate = (value: number | undefined) => (value === undefined ? "none decided" : `${share(value)}%`);
  const rows = (Object.keys(DIMENSIONS) as Dimension[]).map((dimension) => {
    const pairs = judged.verdicts.filter((pair) => pair.dimension === dimension);
    const win = taskWinRate(pairs);
    const controlled = rate(lengthControlledWinRate(pairs));
    if (win === undefined) return `| ${dimension} | none decided | no | ${controlled} |`;
    const tasks = win.tasks === 1 ? "1 task" : `${win.tasks} tasks`;
    const counts = win.tasks >= MIN_TASKS && win.low > 0.5;
    return `| ${dimension} | ${share(win.value)}% (95% interval ${share(win.low)} to ${share(win.high)}, ${tasks}) | ${counts ? "yes" : "no"} | ${controlled} |`;
  });
  const median = (lines: number[]) => percentile(lines.sort((a, b) => a - b), 50);
  const lengths = `Diff lines, median: ${median(judged.verdicts.map((pair) => pair.xLines))} in the runs, ${median(judged.verdicts.map((pair) => pair.yLines))} in the reference.`;
  const note = `Win rate against the reference, resampled by task; it counts only when the interval's lower end is above 50% over at least ${MIN_TASKS} tasks. Greyed out unless calibrate.ts gave kappa 0.6 or more.`;
  return `${model}. ${note}\n\n| Dimension | Win rate | Counts | Length-controlled |\n|---|---|---|---|\n${rows.join("\n")}\n\n${lengths}`;
}
