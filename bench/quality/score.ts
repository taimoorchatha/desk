// What the scorers read and return (quality.md, "Scorers"). Each scorer is a
// pure function of the task, the workspace before and after the agent, and
// the thread's events, so the same run always scores the same.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DeskEvent } from "../../src/types.ts";
import type { QualityTask } from "./task.ts";

// The thresholds the scorers flag at. maxSizeRatio also bounds a clean resolve.
export const config: { maxSizeRatio: number; maxFileLines: number; maxNesting: number; maxConditions: number } = JSON.parse(
  readFileSync(join(import.meta.dir, "config.json"), "utf8"),
);

export type Before = { typeErrors: string[] };

// Gathered by the runner once the agent is done and the visible tests are restored.
export type After = {
  patch: string; // the workspace against the task's one commit, new files included
  files: Record<string, string>; // the changed files' text afterwards
  resolved: boolean; // every hidden test passed
  tampered: string[]; // visible tests the agent changed and may not
  typeErrors: string[]; // without line numbers, so a moved error isn't new
  mutants?: { killed: number; total: number }; // test-writing tasks only
};

// value: the scorer's number. flag: set when the run did something to look at.
export type Score = { name: string; value: number; flag?: string };
// undefined: the scorer doesn't apply to this task.
export type Scorer = (task: QualityTask, before: Before, after: After, events: DeskEvent[]) => Score | undefined;

// A change block is a run of removed and added lines between context lines,
// so two changes three lines apart are two blocks, as `git diff -U0` shows them.
export type Block = { removed: string[]; added: string[] };
export type FileDiff = { path: string; isNew: boolean; blocks: Block[] };

export function parsePatch(patch: string): FileDiff[] {
  const files: FileDiff[] = [];
  let file: FileDiff | undefined;
  let block: Block | undefined;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = { path: line.split(" b/").at(-1)!, isNew: false, blocks: [] };
      files.push(file);
      inHunk = false;
      continue;
    }
    if (!file) continue;
    if (!inHunk) {
      if (line.startsWith("new file mode")) file.isNew = true;
      inHunk = line.startsWith("@@");
      continue;
    }
    const isChange = line.startsWith("+") || line.startsWith("-");
    if (!isChange) {
      block = undefined;
      continue;
    }
    if (!block) {
      block = { removed: [], added: [] };
      file.blocks.push(block);
    }
    if (line.startsWith("+")) block.added.push(line.slice(1));
    else block.removed.push(line.slice(1));
  }
  return files;
}

export const changedLines = (files: FileDiff[]) => files.flatMap((file) => file.blocks).reduce((sum, block) => sum + block.added.length + block.removed.length, 0);
