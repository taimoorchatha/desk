// How often the model's server said "slow down" (429) or "overloaded" (529) in
// the last hour, per model, for Activity (docs/spec/pool.md, "Activity"). Kept
// in memory: only the last hour is shown, and a restart starting it over loses
// nothing that matters. The reply loop calls this where it decides to retry.
export type RateLimitStatus = 429 | 529;
export type RateLimitCount = { model: string; status: RateLimitStatus; count: number };

const HOUR_MS = 3_600_000;
let hits: { at: number; model: string; status: RateLimitStatus }[] = [];

export function noteRateLimit(model: string, status: RateLimitStatus, at: number = Date.now()): void {
  hits = [...hits.filter((hit) => at - hit.at < HOUR_MS), { at, model, status }];
}

export function rateLimitsLastHour(now: number = Date.now()): RateLimitCount[] {
  const counts = new Map<string, RateLimitCount>();
  for (const { at, model, status } of hits) {
    if (now - at >= HOUR_MS) continue;
    const key = `${model}\0${status}`;
    const seen = counts.get(key) ?? { model, status, count: 0 };
    counts.set(key, { ...seen, count: seen.count + 1 });
  }
  return [...counts.values()];
}
