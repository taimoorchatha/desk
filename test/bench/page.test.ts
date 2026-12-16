import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inputLatency, sideBySide } from "../../bench/isolation/page/bench.ts";
import { heavyScript, startPageBench } from "../../bench/isolation/page/serve.ts";
import { leaves } from "../../src/web/packages/panes/layout.ts";
import { parseLayout } from "../../src/web/packages/panes/saved.ts";
import type { LlmRequest } from "../../src/types.ts";
import { startDesk } from "../http/server.ts";

function request(text: string, toolRounds: number): LlmRequest {
  const messages: LlmRequest["messages"] = [{ role: "user", content: [{ type: "text", text }] }];
  for (let round = 0; round < toolRounds; round++) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: `t${round}`, name: "read_file", input: {} }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${round}`, content: "ok" }] });
  }
  return { model: "fake", effort: "medium", system: "", messages, tools: [], maxTokens: 1000 };
}

test("the heavy script's message parses: S steps that read a file, then a last block", () => {
  const message = "heavy steps=2 chunks=200 delay=10";
  const first = heavyScript(request(message, 0));
  expect(first).toMatchObject({ chunks: 200, delayMs: 10, toolCalls: [{ name: "read_file", input: { path: "big.txt" } }] });
  expect(first.text).toContain("## Step 1 notes");
  expect(first.text.length).toBeGreaterThan(1400);
  expect(first.text.length).toBeLessThan(1600);
  expect(heavyScript(request(message, 1)).toolCalls).toHaveLength(1);
  expect(heavyScript(request(message, 2)).toolCalls).toBeUndefined();
});

test("the bench routes exist only in the bench server, behind the guard", async () => {
  const desk = startDesk();
  const out = join(realpathSync(mkdtempSync(join(tmpdir(), "desk-bench-out-"))), "page.json");
  const bench = await startPageBench({ heavy: 2, message: "heavy steps=1 chunks=2 delay=0", warmSteps: 2, secs: 1, out });
  try {
    expect((await desk.api("/bench/page/plan")).status).toBe(404);
    expect((await desk.api("/bench/stats")).status).toBe(404);

    const url = `http://${bench.desk.host}`;
    const plan: any = await (await fetch(`${url}/bench/page/plan`, { headers: bench.desk.headers })).json();
    expect(plan.heavy).toHaveLength(2);
    expect(plan.light).toBeTruthy();
    expect(plan.warmSteps).toBe(2);
    expect((await fetch(`${url}/bench/page/plan`, { headers: { host: bench.desk.host } })).ok).toBe(false);
    expect((await fetch(`${url}/bench/page/steps`, { headers: { host: bench.desk.host } })).ok).toBe(false);
    expect(await (await fetch(`${url}/`)).text()).toContain("<script");

    const post = { method: "POST", headers: { ...bench.desk.headers, "content-type": "application/json" } };
    const steps = async () => ((await (await fetch(`${url}/bench/page/steps`, { headers: bench.desk.headers })).json()) as any).steps;
    expect(await steps()).toBe(0);
    for (const thread of plan.heavy) await fetch(`${url}/api/threads/${thread}/messages`, { ...post, body: JSON.stringify({ text: plan.message, clientId: thread }) });
    while ((await steps()) < 2) await Bun.sleep(50);
    expect(await steps()).toBe(2);

    const saved = await fetch(`${url}/bench/page/results`, { ...post, body: JSON.stringify({ fps: 60 }) });
    expect(saved.status).toBe(204);
    expect(await bench.done).toBe(out);
    expect(JSON.parse(readFileSync(out, "utf8")).page).toEqual({ fps: 60 });
  } finally {
    desk.stop();
    await bench.stop();
    rmSync(join(out, ".."), { recursive: true, force: true });
  }
  expect(existsSync(out)).toBe(false);
});

test("the page script lays out side by side a layout desk's own panes accept, light first", () => {
  const layout = sideBySide(["light", "h1", "h2"]);
  expect(parseLayout(JSON.stringify(layout))).toEqual(layout);
  const panes = leaves(layout.root);
  expect(panes.map((leaf) => leaf.tabs[0]!.thread)).toEqual(["light", "h1", "h2"]);
  expect(layout.focused).toBe(panes[0]!.id);
  expect(layout.root).toMatchObject({ type: "split", ratio: 1 / 3, second: { type: "split", ratio: 1 / 2 } });
});

test("input latency reports p95, the percentile isolation.md budgets", () => {
  const keys = Array.from({ length: 100 }, (_, i) => i + 1);
  expect(inputLatency(keys)).toEqual({ n: 100, p50: 51, p95: 96, p99: 100, max: 100 });
});
