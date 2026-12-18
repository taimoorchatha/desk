// What this month would add up to if it went on at the pace it has had so far
// (docs/spec/pool.md, "Activity"). It is a straight line, not a forecast:
// a chat that stops or starts changes it, and the first day has no pace yet.
import type { Spent } from "./activity.ts";

const DAY_MS = 86_400_000;

export function projectMonth(month: Spent, now: number): Spent | null {
  const start = new Date(now);
  start.setDate(1);
  start.setHours(0, 0, 0, 0);
  const next = new Date(start.getFullYear(), start.getMonth() + 1, 1);
  const elapsedMs = now - start.getTime();
  if (elapsedMs < DAY_MS) return null;
  const scale = (next.getTime() - start.getTime()) / elapsedMs;
  return {
    promptTokens: Math.round(month.promptTokens * scale),
    outputTokens: Math.round(month.outputTokens * scale),
    costUsd: month.costUsd === null ? null : month.costUsd * scale,
  };
}
