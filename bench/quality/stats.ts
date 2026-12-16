// Rates over tasks, and how sure they are (quality.md, "Noise"). Tasks, not
// runs, are the independent unit: three runs of one task are alike. So each
// task contributes one number, and the 95% interval comes from resampling
// tasks with replacement, 10,000 times, from a fixed seed.
import type { Card } from "./card.ts";

export type Interval = { value: number; low: number; high: number };

// mulberry32: a small seeded generator, so the same table gives the same interval.
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

// A statistic over items, with the 95% interval from resampling the items.
export function bootstrap<T>(items: T[], statistic: (sample: T[]) => number, seed = 1, draws = 10_000): Interval {
  const random = seeded(seed);
  const values: number[] = [];
  for (let draw = 0; draw < draws; draw++) {
    const sample = items.map(() => items[Math.floor(random() * items.length)]!);
    values.push(statistic(sample));
  }
  values.sort((a, b) => a - b);
  return { value: statistic(items), low: values[Math.floor(draws * 0.025)]!, high: values[Math.ceil(draws * 0.975) - 1]! };
}

// With few tasks every resample looks alike, so the interval narrows to
// nothing: three tasks that moved together "exclude zero", where a sign test
// gives p = 0.25. Below this many tasks no difference or win counts.
export const MIN_TASKS = 10;

export type TaskInterval = Interval & { tasks: number };

export const taskInterval = (perTask: number[], seed = 1): TaskInterval => ({ ...bootstrap(perTask, mean, seed), tasks: perTask.length });

// Each task's share of runs that pass: 0, ⅓, ⅔ or 1 with three runs.
export function perTaskRate(cards: Card[], passes: (card: Card) => boolean): Map<string, number> {
  const runs = new Map<string, boolean[]>();
  for (const card of cards) runs.set(card.task, [...(runs.get(card.task) ?? []), passes(card)]);
  return new Map([...runs].map(([task, results]) => [task, results.filter(Boolean).length / results.length]));
}

// pass^k: the share of tasks where every run passed.
export const allRunsPass = (perTask: Map<string, number>) => [...perTask.values()].filter((rate) => rate === 1).length / perTask.size;

export const isClean = (card: Card) => card.clean;
export const isResolved = (card: Card) => card.scores.some((score) => score.name === "resolved" && score.value === 1);

// Variant b minus variant a, paired by task: only tasks both ran count.
export function pairedDifference(a: Map<string, number>, b: Map<string, number>, seed = 1): TaskInterval {
  const differences = [...a.keys()].filter((task) => b.has(task)).map((task) => b.get(task)! - a.get(task)!);
  return taskInterval(differences, seed);
}

// A difference counts only over enough tasks, when its interval excludes zero.
export function isMeasurable(difference: TaskInterval): boolean {
  const excludesZero = difference.low > 0 || difference.high < 0;
  return difference.tasks >= MIN_TASKS && excludesZero;
}

export function describeDifference(difference: TaskInterval): string {
  if (difference.tasks < MIN_TASKS) return `too few tasks (${difference.tasks}) to tell`;
  const points = (share: number) => `${share > 0 ? "+" : ""}${(100 * share).toFixed(0)}`;
  const interval = `95% interval ${points(difference.low)} to ${points(difference.high)}, ${difference.tasks} tasks`;
  if (!isMeasurable(difference)) return `no measurable difference (${interval})`;
  return `${points(difference.value)} points (${interval})`;
}
