import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMetricsRoutes, INPUT_DELAY_SERIES, LONG_TASK_SERIES } from "../../src/http/metrics.ts";
import { createRoutes } from "../../src/http/routes.ts";
import { openMetrics, type Metrics } from "../../src/store/metrics.ts";
import { startDesk } from "./server.ts";

let dir: string;
let metrics: Metrics;
let desk: ReturnType<typeof startDesk>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "desk-metrics-http-"));
  metrics = openMetrics(join(dir, "metrics.db"));
  desk = startDesk({ extraRoutes: (guard) => createMetricsRoutes({ guard, metrics }) });
});
afterEach(() => {
  desk.stop();
  metrics.close();
  rmSync(dir, { recursive: true, force: true });
});

const PATH = "/api/metrics/page";
const rows = (series: string) => metrics.read(series, 0);

test("a page summary becomes one rollup row per series", async () => {
  const res = await desk.api(PATH, { inputDelay: [20, 40, 80], longTasks: [60] });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(rows(INPUT_DELAY_SERIES).map((row) => [row.max, row.count])).toEqual([[80, 3]]);
  expect(rows(LONG_TASK_SERIES).map((row) => [row.max, row.count])).toEqual([[60, 1]]);
});

test("every guard check applies: session, Host, Origin and JSON", async () => {
  const body = JSON.stringify({ inputDelay: [20], longTasks: [] });
  const url = `http://${desk.host}${PATH}`;
  const post = (headers: Record<string, string>) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  expect((await post({ host: desk.host, origin: `http://${desk.host}` })).status).toBe(401);
  expect((await post({ ...desk.headers, origin: "http://evil.test" })).status).toBe(403);
  expect((await post({ ...desk.headers, host: "evil.test" })).status).toBe(421);
  expect((await post({ ...desk.headers, "content-type": "text/plain" })).status).toBe(415);
  expect(rows(INPUT_DELAY_SERIES)).toEqual([]);
});

test("a body over the size cap is refused before it is read", async () => {
  const huge = { inputDelay: Array(20000).fill(20), longTasks: [] };
  expect((await desk.api(PATH, huge)).status).toBe(413);
  expect(rows(INPUT_DELAY_SERIES)).toEqual([]);
});

test("a body that isn't plain numbers in a bounded array is refused", async () => {
  for (const bad of [{ inputDelay: ["20"], longTasks: [] }, { inputDelay: [-1], longTasks: [] }, { inputDelay: Array(1001).fill(1), longTasks: [] }, { longTasks: [] }, { inputDelay: [], longTasks: [1e12] }]) {
    expect((await desk.api(PATH, bad)).status).toBe(400);
  }
  expect(rows(INPUT_DELAY_SERIES)).toEqual([]);
});

test("with no metrics store the route answers that metrics are off, after the guard", async () => {
  const off = startDesk({ extraRoutes: (guard) => createMetricsRoutes({ guard }) });
  const unsigned = await fetch(`http://${off.host}${PATH}`, { method: "POST", headers: { host: off.host, origin: `http://${off.host}`, "content-type": "application/json" }, body: "{}" });
  expect(unsigned.status).toBe(401);
  expect((await off.api(PATH, { inputDelay: [], longTasks: [] })).status).toBe(503);
  off.stop();
});

test("desk's own routes include the page route, so serve.ts need only pass a store", () => {
  expect(Object.keys(createRoutes({ ...desk.deps, metrics }))).toContain(PATH);
});
