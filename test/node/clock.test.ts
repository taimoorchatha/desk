import { expect, test } from "bun:test";
import { createClock } from "../../src/node/clock.ts";

function scriptedNow(times: number[]): () => number {
  let i = 0;
  return () => times[Math.min(i++, times.length - 1)]!;
}

function expectStrictlyIncreasing(stamps: string[]) {
  for (let i = 1; i < stamps.length; i++) {
    expect(stamps[i]! > stamps[i - 1]!).toBe(true);
  }
}

test("format is 13-digit milliseconds, a dash, and a 6-digit counter", () => {
  const clock = createClock(() => 1_700_000_000_123);
  expect(clock.tick()).toBe("1700000000123-000000");
  expect(clock.tick()).toBe("1700000000123-000001");
  expect(createClock(() => 42).tick()).toBe("0000000000042-000000");
});

test("a newer wall clock resets the counter", () => {
  const clock = createClock(scriptedNow([1000, 1000, 2000]));
  expect([clock.tick(), clock.tick(), clock.tick()]).toEqual([
    "0000000001000-000000",
    "0000000001000-000001",
    "0000000002000-000000",
  ]);
});

test("ticks never go backwards when the wall clock does", () => {
  const clock = createClock(scriptedNow([5000, 4000, 3000, 5000, 4999, 6000, 1]));
  const stamps = Array.from({ length: 7 }, () => clock.tick());
  expectStrictlyIncreasing(stamps);
  expect(stamps[1]).toBe("0000000005000-000001");
  expect(stamps[5]).toBe("0000000006000-000000");
});

test("a full counter borrows the next millisecond instead of overflowing", () => {
  const clock = createClock(() => 1000);
  let last = "";
  for (let i = 0; i <= 1_000_000; i++) last = clock.tick();
  expect(last).toBe("0000000001001-000000");
  expectStrictlyIncreasing([last, clock.tick()]);
});

test("a seeded clock ticks after the seed even when the wall clock is behind it", () => {
  const clock = createClock(() => 1000, "0000000005000-000007");
  expect(clock.tick()).toBe("0000000005000-000008");
  expect(clock.tick()).toBe("0000000005000-000009");
});

test("a seeded clock follows the wall clock once it passes the seed", () => {
  const clock = createClock(() => 9000, "0000000005000-000007");
  expect(clock.tick()).toBe("0000000009000-000000");
});

test("the default clock follows Date.now", () => {
  const before = Date.now();
  const ms = Number(createClock().tick().slice(0, 13));
  expect(ms).toBeGreaterThanOrEqual(before);
  expect(ms).toBeLessThanOrEqual(Date.now());
});
