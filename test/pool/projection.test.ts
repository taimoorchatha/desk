import { expect, test } from "bun:test";
import { projectMonth } from "../../src/pool/projection.ts";

const month = { promptTokens: 1000, outputTokens: 100, costUsd: 3 };

test("ten days into a 30-day month, the month is three times what has been spent", () => {
  const tenDaysIn = new Date(2026, 10, 11).getTime(); // 1 to 11 November: ten whole days elapsed
  expect(projectMonth(month, tenDaysIn)).toEqual({ promptTokens: 3000, outputTokens: 300, costUsd: 9 });
});

test("the month's length is the month's own, so February has fewer days to go", () => {
  const tenDaysIn = new Date(2027, 1, 11).getTime();
  expect(projectMonth(month, tenDaysIn)?.costUsd).toBeCloseTo(3 * 2.8);
});

test("the first day has no pace yet, and a model with no price projects no cost", () => {
  expect(projectMonth(month, new Date(2026, 11, 1, 20).getTime())).toBeNull();
  expect(projectMonth({ ...month, costUsd: null }, new Date(2026, 11, 11).getTime())?.costUsd).toBeNull();
});
