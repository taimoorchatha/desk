import { expect, test } from "bun:test";
import { retryDelays } from "../src/retry.ts";
import { uploadRetry } from "../src/settings.ts";
import { withRetry } from "../src/with-retry.ts";

test("a cap stops any single wait from growing past it", () => {
  expect(retryDelays({ attempts: 5, baseMs: 100, maxMs: 300 })).toEqual([100, 200, 300, 300, 300]);
});

test("uploads wait at most five seconds between tries, and still try as often", () => {
  expect(uploadRetry.maxMs).toBe(5000);
  expect(Math.max(...retryDelays(uploadRetry))).toBe(5000);
  expect(retryDelays(uploadRetry)).toHaveLength(8);
});

test("withRetry sleeps the capped waits", async () => {
  const slept: number[] = [];
  const failing = async () => Promise.reject(new Error("down"));
  const sleep = async (ms: number) => void slept.push(ms);
  await expect(withRetry(failing, { attempts: 3, baseMs: 400, maxMs: 500 }, sleep)).rejects.toThrow("down");
  expect(slept).toEqual([400, 500, 500]);
});
