// What Activity shows that the page can't work out for itself: the machine's
// facts, what each chat's commands use, and what each chat spent today and
// this month (docs/spec/pool.md, "Activity"). The chats' states come from the
// page's own copy of the log, and the strain from the pool.state frame.
import type { Database } from "bun:sqlite";
import { costOf, priceOf, pricesChecked } from "../llm/prices.ts";
import type { Metrics } from "../store/metrics.ts";
import { localDay, usageThisMonth } from "../store/usage.ts";
import type { Usage } from "../types.ts";
import type { Cores } from "./probe/index.ts";
import { type Hour, lastHour } from "./hour.ts";
import { projectMonth } from "./projection.ts";
import { type RateLimitCount, rateLimitsLastHour } from "./rate-limits.ts";
import type { FreeDisk, Sample } from "./sampler.ts";
import type { Watch } from "./watch.ts";

export type MachineFacts = {
  logicalCores: number;
  performanceCores?: number;
  efficiencyCores?: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  swapUsedBytes: number;
  freeDisk: FreeDisk[];
  onBattery: boolean;
  heat?: string;
  // In cores busy, as the sampler read them
  cpu: { machine: number; desk: number; commands: number; others: number };
};

// Prompt tokens count the cache's, so a chat that mostly reads its cache still shows how much it sent.
export type Spent = { promptTokens: number; outputTokens: number; costUsd: number | null };
// projection: the month at its pace so far, null on the first day of the month
export type ThreadUsage = { thread: string; provider: string; model: string; today: Spent; month: Spent; projection: Spent | null };
export type Activity = {
  machine: MachineFacts | null;
  commands: Record<string, { cores: number; memoryBytes: number }>;
  usage: ThreadUsage[];
  // The date each provider's prices were checked, for providers with prices
  pricesChecked: Record<string, string>;
  rateLimits: RateLimitCount[];
  hour: Hour;
};

// history is the sampler's ring, oldest first; metrics is metrics.db, when desk could open it
export type ActivityDeps = { db: Database; sample?: Sample; history?: Sample[]; metrics?: Metrics; cores: Cores; watch: Watch; now: number };

function spent(provider: string, model: string, usage: Usage, isLong: boolean): Spent {
  const price = priceOf(provider, model);
  return {
    promptTokens: usage.input + usage.cacheRead + usage.cacheWrite,
    outputTokens: usage.output,
    costUsd: price ? costOf(price, usage, isLong) : null,
  };
}

function machineFacts({ sample, cores }: Pick<ActivityDeps, "sample" | "cores">): MachineFacts | null {
  if (!sample) return null;
  const { memory } = sample;
  return {
    logicalCores: sample.logicalCores,
    performanceCores: cores.performance,
    efficiencyCores: cores.efficiency,
    memoryUsedBytes: memory.totalBytes - memory.availableBytes,
    memoryTotalBytes: memory.totalBytes,
    swapUsedBytes: memory.swapUsedBytes,
    freeDisk: sample.disk,
    onBattery: sample.onBattery,
    heat: sample.heat,
    cpu: sample.cpu,
  };
}

export function buildActivity(deps: ActivityDeps): Activity {
  const memory = deps.watch.footprintByThread();
  const commands: Activity["commands"] = {};
  for (const [thread, cores] of deps.watch.coresByThread()) commands[thread] = { cores: Math.round(cores * 10) / 10, memoryBytes: memory.get(thread) ?? 0 };

  const usage = usageThisMonth(deps.db, localDay(deps.now)).map((row) => {
    const month = spent(row.provider, row.model, row.month, row.isLong);
    return { thread: row.thread, provider: row.provider, model: row.model, today: spent(row.provider, row.model, row.today, row.isLong), month, projection: projectMonth(month, deps.now) };
  });
  const checked: Activity["pricesChecked"] = {};
  for (const { provider } of usage) {
    const date = pricesChecked(provider);
    if (date) checked[provider] = date;
  }
  return { machine: machineFacts(deps), commands, usage, pricesChecked: checked, rateLimits: rateLimitsLastHour(deps.now), hour: lastHour(deps.history ?? [], deps.metrics, deps.now) };
}
