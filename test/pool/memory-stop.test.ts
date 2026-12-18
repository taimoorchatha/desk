import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultBudget } from "../../src/pool/budget.ts";
import type { Memory } from "../../src/pool/probe/index.ts";
import { isMemoryLow, memoryStopMessage } from "../../src/pool/memory-stop.ts";
import { commandWatch, createWatch } from "../../src/pool/watch.ts";
import { runCommandTool } from "../../src/tools/run-command.ts";

const GB = 1024 ** 3;
const calm: Memory = { totalBytes: 16 * GB, availableBytes: 8 * GB, swapTotalBytes: 0, swapUsedBytes: 0, pressure: "normal" };
const input = { usedBytes: 14 * GB, budgetBytes: 6.5 * GB, capacityBytes: 48 * GB, memory: calm, swapGrowthBytes: 0 };

test("the default budget follows pool.md's two worked examples", () => {
  expect(defaultBudget(16, 64 * GB)).toMatchObject({ cores: 2, memoryBytes: 6.5 * GB, capacityCores: 14, capacityBytes: 48 * GB });
  expect(defaultBudget(8, 16 * GB)).toMatchObject({ cores: 2, memoryBytes: 4 * GB, capacityCores: 6 });
  // Never under 1 GB, and never more cores than there are
  expect(defaultBudget(2, 1 * GB)).toMatchObject({ cores: 1, memoryBytes: 1 * GB });
});

test("memory is low on pressure, on a stall, or on 1 GB of swap in a minute", () => {
  expect(isMemoryLow(calm, 0)).toBe(false);
  expect(isMemoryLow({ ...calm, pressure: "warn" }, 0)).toBe(true);
  expect(isMemoryLow({ ...calm, pressure: undefined, stallPercent: 12 }, 0)).toBe(true);
  expect(isMemoryLow(calm, 1.5 * GB)).toBe(true);
});

test("a command over twice its budget goes only when memory is low", () => {
  expect(memoryStopMessage(input)).toBeUndefined();
  const message = memoryStopMessage({ ...input, memory: { ...calm, pressure: "warn" } });
  expect(message).toBe("Stopped: it used 14.0 GB, more than twice its 6.5 GB budget, while the machine was running out of memory. Run it with fewer workers; memory grows with them.");
  // Over the budget but under twice it
  expect(memoryStopMessage({ ...input, usedBytes: 12 * GB, memory: { ...calm, pressure: "warn" } })).toBeUndefined();
});

test("a command over all the memory commands may use goes whatever the machine says", () => {
  expect(memoryStopMessage({ ...input, usedBytes: 50 * GB })).toContain("more than the 48.0 GB desk lets commands use in all");
});

function runningWatch(usedBytes: number, memory = calm) {
  const stopped: string[] = [];
  const watch = createWatch({
    table: () => [[10, 1]],
    sessionOf: () => 10,
    usage: () => ({ cpuMs: 0, childCpuMs: 0, footprintBytes: usedBytes }),
    kill: () => {},
    memory: () => memory,
    budget: () => ({ cores: 2, memoryBytes: 6.5 * GB, capacityCores: 14, capacityBytes: 48 * GB }),
    now: () => 0,
  });
  watch.track({ pid: 10, thread: "t", workspace: "/ws", stop: (message) => stopped.push(message) });
  watch.sample();
  watch.sample();
  return stopped;
}

test("the watch stops a command once, at the sample that sees it over", () => {
  expect(runningWatch(14 * GB)).toEqual([]);
  expect(runningWatch(14 * GB, { ...calm, pressure: "critical" })).toHaveLength(1);
});

test("swap that grew by over 1 GB since the watch began makes memory low", () => {
  let swapUsedBytes = 0;
  const stopped: string[] = [];
  const watch = createWatch({
    table: () => [[10, 1]],
    sessionOf: () => 10,
    usage: () => ({ cpuMs: 0, childCpuMs: 0, footprintBytes: 14 * GB }),
    kill: () => {},
    memory: () => ({ ...calm, swapUsedBytes }),
    budget: () => ({ cores: 2, memoryBytes: 6.5 * GB, capacityCores: 14, capacityBytes: 48 * GB }),
    now: () => 0,
  });
  watch.track({ pid: 10, thread: "t", workspace: "/ws", stop: (message) => stopped.push(message) });
  watch.sample();
  swapUsedBytes = 2 * GB;
  watch.sample();
  expect(stopped).toHaveLength(1);
});

const ws = realpathSync(mkdtempSync(join(tmpdir(), "desk-memstop-")));
const thread = `t-ms-${process.pid}`;
afterAll(() => {
  rmSync(ws, { recursive: true, force: true });
  rmSync(join(tmpdir(), `desk-${thread}`), { recursive: true, force: true });
});

test("run_command ends a command the watch stops, and its result says why", async () => {
  const track = spyOn(commandWatch, "track").mockImplementation((spec) => {
    setTimeout(() => spec.stop("Stopped: it used 14.2 GB, a test says so."), 100);
    return () => {};
  });
  const result = await runCommandTool.run(runCommandTool.parse({ command: "sleep 30" }), { workspace: ws, thread, signal: new AbortController().signal, seen: new Map() });
  track.mockRestore();
  expect(result.isError).toBe(true);
  expect(result.output.startsWith("Stopped: it used 14.2 GB, a test says so.")).toBe(true);
});
