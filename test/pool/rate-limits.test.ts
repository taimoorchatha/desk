import { expect, test } from "bun:test";
import { noteRateLimit, rateLimitsLastHour } from "../../src/pool/rate-limits.ts";

const HOUR = 3_600_000;

test("hits older than an hour are no longer counted", () => {
  const start = 10 * HOUR;
  noteRateLimit("hour-model", 429, start);
  noteRateLimit("hour-model", 429, start + 30 * 60_000);
  noteRateLimit("hour-model", 529, start + 30 * 60_000);
  const mine = (now: number) => rateLimitsLastHour(now).filter((count) => count.model === "hour-model");
  expect(mine(start + 40 * 60_000)).toEqual([{ model: "hour-model", status: 429, count: 2 }, { model: "hour-model", status: 529, count: 1 }]);
  expect(mine(start + HOUR + 1)).toEqual([{ model: "hour-model", status: 429, count: 1 }, { model: "hour-model", status: 529, count: 1 }]);
});
