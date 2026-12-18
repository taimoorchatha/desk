// The meter and the chat's cores (docs/spec/pool.md, "What you see"), rendered as text.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PoolState } from "../../src/types.ts";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { CoresHeader, CoresMark } from "../../src/web/packages/pool/cores.tsx";
import { meterText, PoolMeter } from "../../src/web/packages/pool/meter.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";

const calm: PoolState = { type: "pool.state", strain: "calm", reason: "", deskPercent: 18, totalPercent: 40, memoryPercent: 61, commands: 0, cores: {} };
const html = (store: Store, node: React.ReactNode) => renderToStaticMarkup(<StoreContext.Provider value={store}>{node}</StoreContext.Provider>);

test("the meter says the strain in words, then what is running and what desk uses", () => {
  expect(meterText(calm, 1)).toBe("calm · 1 agent running · 0 commands running · desk 18% of CPU · memory 61%");
  const strained: PoolState = { ...calm, strain: "strained", reason: "memory nearly full", commands: 2 };
  expect(meterText(strained, 3)).toBe("strained · memory nearly full · 3 agents running · 2 commands running · desk 18% of CPU · memory 61%");
});

test("the meter shows nothing until desk says how the machine is, then wears the strain as an attribute for its colour", () => {
  const store = createStore();
  expect(html(store, <PoolMeter store={store} status={null} page={null} />)).toBe("");
  store.apply({ ...calm, strain: "busy", reason: "CPU is busy" });
  const meter = html(store, <PoolMeter store={store} status={null} page={null} />);
  expect(meter).toContain('data-strain="busy"');
  expect(meter).toContain("busy · CPU is busy");
});

test("model or tool text is never rendered as HTML", () => {
  const store = createStore();
  store.apply({ ...calm, reason: "<img src=x onerror=alert(1)>" });
  expect(html(store, <PoolMeter store={store} status={null} page={null} />)).not.toContain("<img");
});

function chatWithBranch() {
  const store = createStore();
  const created = (thread: string, branch?: object) => ({ type: "event" as const, event: { id: thread, cursor: Number(thread.slice(1)), thread, type: "thread.created", at: "2026-01-01T00:00:00Z", data: { title: "x", model: "m", workspace: "/w", ...(branch ? { branch } : {}) } } });
  store.apply(created("t1") as never);
  store.apply(created("t2", { chat: "t1", from: "t1", after: "e", through: "e" }) as never);
  store.apply({ type: "synced", cursor: 2 });
  return store;
}

test("a chat's mark and header add up its branches' cores, and say nothing when none are used", () => {
  const store = chatWithBranch();
  expect(html(store, <CoresMark thread="t1" />)).toBe("");
  store.apply({ ...calm, cores: { t1: 1, t2: 1.5 } });
  expect(html(store, <CoresMark thread="t1" />)).toContain("3 cores");
  expect(html(store, <CoresHeader thread="t2" />)).toContain("using 3 cores");
  store.apply({ ...calm, cores: { t1: 1 } });
  expect(html(store, <CoresMark thread="t1" />)).toContain(">1 core<");
});

test("two branches at 0.2 cores each say 1 core, since the chat's sum is rounded up once", () => {
  const store = chatWithBranch();
  store.apply({ ...calm, cores: { t1: 0.2, t2: 0.2 } });
  expect(html(store, <CoresMark thread="t1" />)).toContain(">1 core<");
  store.apply({ ...calm, cores: { t1: 0.1 } });
  expect(html(store, <CoresMark thread="t1" />)).toContain(">1 core<");
  store.apply({ ...calm, cores: {} });
  expect(html(store, <CoresMark thread="t1" />)).toBe("");
});

test("the pool package is one of the built-ins, so it can be turned off like any other", () => {
  expect(builtinPackages.map((pkg) => pkg.id)).toContain("pool");
});
