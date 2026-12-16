// A task run's quality card: every scorer's result side by side, never
// collapsed into one score, and whether the run is a clean resolve.
import type { DeskEvent } from "../../src/types.ts";
import type { After, Before, Score } from "./score.ts";
import { scorers } from "./scorers/index.ts";
import type { QualityTask } from "./task.ts";

export type Card = { task: string; scores: Score[]; clean: boolean };

// The headline (quality.md): resolved, no tampering and nothing outside scope
// (both scope's), no new type errors, and within the size bound. Each scorer
// flags exactly when its part fails.
const CLEAN_NEEDS = ["resolved", "scope", "types", "size"];

export function qualityCard(task: QualityTask, before: Before, after: After, events: DeskEvent[]): Card {
  const scores: Score[] = [];
  for (const scorer of scorers) {
    const score = scorer(task, before, after, events);
    if (score) scores.push(score);
  }
  const isUnflagged = (name: string) => scores.some((score) => score.name === name && score.flag === undefined);
  return { task: task.id, scores, clean: CLEAN_NEEDS.every(isUnflagged) };
}
