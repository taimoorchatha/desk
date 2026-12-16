// isolation.md's server budget. A run's p99 turn and longest stall are each
// one sample (about 70 light turns in 15 s), so every row is judged on the
// median of the runs given for that scenario, usually 3.
import type { Run } from "./run.ts";

export const BUDGET = { delayP99: 50, overIdle: 30, turnP99: 400, stall: 350, frameDelayP99: 20, heavyTurns: 1 };

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

// Returns one line per missed row; none means every row passed.
export function checkBudget(runs: Run[]): string[] {
  const idleRuns = runs.filter((run) => run.kind === "none");
  if (idleRuns.length === 0) return ["no idle run to compare the light turn with"];
  const idle = median(idleRuns.map((run) => run.turn.p50));

  const byScenario = new Map<string, Run[]>();
  for (const run of runs.filter((each) => each.kind !== "none")) {
    const key = `${run.kind} x${run.n} tabs=${run.tabs}`;
    byScenario.set(key, [...(byScenario.get(key) ?? []), run]);
  }
  const misses: string[] = [];
  for (const [key, group] of byScenario) {
    const at = (pick: (run: Run) => number) => median(group.map(pick));
    const rows: [string, number, number][] = [
      ["event delay p99", at((run) => run.delay.p99), BUDGET.delayP99],
      ["light turn p50", at((run) => run.turn.p50), idle + BUDGET.overIdle],
      ["light turn p99", at((run) => run.turn.p99), BUDGET.turnP99],
      ["longest stall", at((run) => run.delay.max), BUDGET.stall],
      ["frame delay p99", at((run) => run.frameDelay.p99), BUDGET.frameDelayP99],
    ];
    for (const [name, value, limit] of rows) {
      if (value > limit) misses.push(`${key}: ${name} ${value.toFixed(1)} ms, over ${limit.toFixed(1)}`);
    }
    const fewestTurns = at((run) => Math.min(...run.heavyTurns));
    if (fewestTurns < BUDGET.heavyTurns) misses.push(`${key}: a heavy thread finished ${fewestTurns} turns, under ${BUDGET.heavyTurns}`);
  }
  return misses;
}
