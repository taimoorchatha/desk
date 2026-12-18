import { expect, test } from "bun:test";
import { createStore } from "../../src/web/store.ts";
import type { PoolState } from "../../src/types.ts";

const state: PoolState = { type: "pool.state", strain: "strained", reason: "memory nearly full", deskPercent: 5, totalPercent: 90, memoryPercent: 95, commands: 0, cores: {} };

test("a pool.state frame is kept as the machine's state and tells only those who listen for it", () => {
  const store = createStore();
  expect(store.get().pool).toBeNull();
  let told = 0;
  let otherTold = 0;
  store.subscribe("pool", () => told++);
  store.subscribe("threads", () => otherTold++);
  store.apply(state);
  expect(store.get().pool).toBe(state);
  expect(told).toBe(1);
  expect(otherTold).toBe(0);
  // Never part of the log: the cursor and threads are untouched
  expect(store.get().cursor).toBe(0);
});
