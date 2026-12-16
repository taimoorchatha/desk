// Verification without Prettier: a task passes when every expected file
// matches the workspace once line endings, trailing spaces and runs of blank
// lines are normalised. A file that matches only with all whitespace removed
// is a format-only difference, which doesn't count as a success.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Worst last: a task's verdict is the worst of its files'.
const VERDICTS = ["match", "format-only", "differs", "missing"] as const;
export type Verdict = (typeof VERDICTS)[number];

export function normalise(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd());
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "");
}

export function compare(expected: string, actual: string): Verdict {
  if (normalise(expected) === normalise(actual)) return "match";
  const squashed = (text: string) => text.replace(/\s+/g, "");
  return squashed(expected) === squashed(actual) ? "format-only" : "differs";
}

// The lines the two texts share at the start and at the end; what lies between is the change.
export function sharedEnds(before: string[], after: string[]): { head: number; tail: number } {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  const room = Math.min(before.length, after.length) - head;
  while (tail < room && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return { head, tail };
}

// One hunk from `actual` to `expected` with two lines of context: what a retry shows the model.
export function diffText(path: string, actual: string, expected: string): string {
  const before = actual.split("\n");
  const after = expected.split("\n");
  const { head, tail } = sharedEnds(before, after);
  const from = Math.max(0, head - 2);
  const lines = [`--- ${path} (now)`, `+++ ${path} (expected)`, `@@ line ${from + 1} @@`];
  for (const line of before.slice(from, head)) lines.push(` ${line}`);
  for (const line of before.slice(head, before.length - tail)) lines.push(`-${line}`);
  for (const line of after.slice(head, after.length - tail)) lines.push(`+${line}`);
  for (const line of before.slice(before.length - tail, before.length - tail + 2)) lines.push(` ${line}`);
  return lines.join("\n");
}

// `expected` maps workspace-relative paths to their content after the change.
export function verifyWorkspace(expected: Record<string, string>, workspace: string) {
  const files: Record<string, Verdict> = {};
  let worst = 0;
  for (const [path, text] of Object.entries(expected)) {
    const abs = join(workspace, path);
    const verdict = existsSync(abs) ? compare(text, readFileSync(abs, "utf8")) : "missing";
    files[path] = verdict;
    worst = Math.max(worst, VERDICTS.indexOf(verdict));
  }
  return { verdict: VERDICTS[worst]!, files };
}
