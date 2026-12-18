import { afterEach, beforeEach, expect, test } from "bun:test";
import { noteRateLimit } from "../../src/pool/rate-limits.ts";
import { appendEvent } from "../../src/store/events.ts";
import type { Activity } from "../../src/pool/activity.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
beforeEach(() => (desk = startDesk()));
afterEach(() => desk.stop());

const get = (headers: Record<string, string>) => fetch(`http://${desk.host}/api/activity`, { headers });

function reply(model: string, provider?: string) {
  const usage = { input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 };
  const data = { executionId: "e", model, content: [], stopReason: "end_turn", usage, ...(provider && { provider }) };
  appendEvent(desk.db, "node-a", desk.deps.clock, { thread: "t1", type: "msg.assistant", data });
}

test("it answers a signed-in page with this month's spend, priced where a price is known", async () => {
  reply("claude-opus-5-5");
  reply("claude-opus-5-5");
  reply("qwen-local", "ollama");
  noteRateLimit("claude-opus-5-5", 429);
  const res = await get(desk.headers);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const activity = (await res.json()) as Activity;
  const byModel = Object.fromEntries(activity.usage.map((row) => [row.model, row]));
  // Two replies of 1M in and 0.1M out at $4 and $20 per million
  expect(byModel["claude-opus-5-5"]!.today).toEqual({ promptTokens: 2_000_000, outputTokens: 200_000, costUsd: 12 });
  expect(byModel["claude-opus-5-5"]!.month).toEqual(byModel["claude-opus-5-5"]!.today);
  expect(byModel["qwen-local"]!.today.costUsd).toBeNull();
  expect(activity.hour.budgets).toEqual({ loopP99Ms: 50, inputDelayP95Ms: 33 });
  expect(activity.pricesChecked).toEqual({ anthropic: "2026-12-18" });
  expect(activity.rateLimits.find((count) => count.model === "claude-opus-5-5")?.count).toBeGreaterThanOrEqual(1);
});

test("a request with no session is refused, and one for another Host too", async () => {
  expect((await get({ host: desk.host })).status).toBe(401);
  expect((await get({ ...desk.headers, host: "evil.test" })).status).toBe(421);
});
