// Which events record a model call desk paid for, and what it cost. Activity's
// usage_daily and YOLO's spending cap both read it, so a summary written
// beside a chat is counted wherever a reply is. No Bun APIs: the page folds
// YOLO's state with it too.
import type { DeskEvent, EventData, Usage } from "../types.ts";

export type BilledCall = { provider: string; model: string; usage: Usage };

// context.summarised is CPJ's type and isn't in EventData yet.
type SummaryCall = { provider?: string; model: string; usage: Partial<Usage> };

// A context.compacted that applied a prepared summary copies its usage, which
// the context.prepared already counted when it was written. Counting both
// would bill that one call twice.
export function billedCall(event: Pick<DeskEvent, "type" | "data">): BilledCall | undefined {
  const countsApplied = event.type === "context.compacted" && !(event.data as EventData["context.compacted"]).prepared;
  // A call that gave no summary is still billed (AN2); its usage is set when it was.
  const isBilledFailure = event.type === "context.compaction_failed" && (event.data as EventData["context.compaction_failed"]).usage !== undefined;
  const isSummaryCall = countsApplied || isBilledFailure || event.type === "context.prepared" || event.type === "context.summarised";
  if (event.type !== "msg.assistant" && !isSummaryCall) return undefined;

  const data = event.data as SummaryCall;
  // A projection runs inside appendEvent's transaction, so one that throws would refuse the
  // append: a usage that lacks a number counts as zero rather than failing.
  const usage: Usage = { input: data.usage.input ?? 0, output: data.usage.output ?? 0, cacheRead: data.usage.cacheRead ?? 0, cacheWrite: data.usage.cacheWrite ?? 0 };
  return { provider: data.provider ?? "anthropic", model: data.model, usage };
}
