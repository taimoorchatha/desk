// The context meter: a ring and a percentage from the newest reply's usage.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoredEvent } from "../../src/types.ts";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { ContextMeter } from "../../src/web/packages/compaction/meter.tsx";
import { refreshModels } from "../../src/web/models.ts";
import { emptyModelLists } from "./models-kit.ts";

const realFetch = globalThis.fetch;
const models = [
  { id: "claude-opus-5-5", name: "Opus", contextWindow: 200_000, efforts: [] },
  { id: "claude-mystery", name: "Mystery", contextWindow: 0, efforts: [] },
];

beforeAll(async () => {
  globalThis.fetch = (async () => Response.json(models)) as any;
  await refreshModels();
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}
const created = (extra = {}, model = "claude-opus-5-5") => event("thread.created", { title: "t", model, effort: "high", system: "s", ...extra });
const reply = (usage: { input: number; output: number; cacheRead: number; cacheWrite: number }) =>
  event("msg.assistant", { executionId: "x", model: "claude-opus-5-5", content: [], stopReason: "end_turn", usage });
const meter = (events: StoredEvent[]) => renderToStaticMarkup(<ContextMeter thread="t1" running={false} events={events} />);
const used = (total: number) => reply({ input: total - 300, output: 100, cacheRead: 100, cacheWrite: 100 });

test("it is registered as a composer action", () => {
  const pkg = builtinPackages.find((each) => each.id === "compaction")!;
  expect([pkg.slots!["composer.action"]].flat().map((each) => each?.render)).toContain(ContextMeter);
});

test("a reply's input, cache and output make the percentage, and the hover gives the numbers", () => {
  const html = meter([created(), used(68_210)]);
  expect(html).toContain("34%");
  expect(html).toContain("Context: 68,210 of 200,000 tokens, from the last reply.");
  expect(html).toContain('data-level="ok"');
});

test("only the newest reply counts", () => {
  expect(meter([created(), used(150_000), used(20_000)])).toContain("10%");
});

test("the newest reply in thread order counts, even when an older one arrives last", () => {
  const newer = { ...used(20_000), epoch: 1 };
  const olderArrivingLast = { ...used(150_000), epoch: 0 };
  expect(meter([created(), newer, olderArrivingLast])).toContain("10%");
});

test("nothing shows before the first reply", () => {
  expect(meter([created()])).toBe("");
});

test("amber from 90% of the trigger (144,000 of 200,000), red past the window", () => {
  expect(meter([created(), used(143_000)])).toContain('data-level="ok"');
  expect(meter([created(), used(145_000)])).toContain('data-level="amber"');
  expect(meter([created(), used(210_000)])).toContain('data-level="red"');
});

test("an unknown window shows the tokens alone", () => {
  const html = meter([created({}, "claude-mystery"), used(76_000)]);
  expect(html).toContain(">76k<");
  expect(html).not.toContain("%");
  expect(html).not.toContain("<svg");
  expect(html).toContain("window isn&#x27;t known");
});

test("a model the list doesn't hold has an unknown window", () => {
  expect(meter([created({}, "gone"), used(5_000)])).toContain(">5k<");
});

test("side questions and imported records show no meter", () => {
  expect(meter([created({ kind: "btw" }), used(5_000)])).toBe("");
  expect(meter([created({ kind: "imported" }), used(5_000)])).toBe("");
});

test("it waits for the thread's first event", () => {
  expect(meter([])).toBe("");
});

afterAll(emptyModelLists);
