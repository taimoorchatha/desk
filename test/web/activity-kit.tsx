// Builds a page's copy of the log for Activity's tests.
import type { Activity } from "../../src/pool/activity.ts";
import type { ServerFrame } from "../../src/types.ts";
import { createStore } from "../../src/web/store.ts";

export const T0 = 1_800_000_000_000;
let cursor = 0;
export function event(thread: string, type: string, data: object, at = T0): ServerFrame {
  cursor++;
  return { type: "event", event: { id: `e${cursor}`, origin: "o", originSeq: cursor, thread, type, v: 1, at: `${at}-000000`, epoch: 0, data, cursor } };
}
export const created = (thread: string, extra: object = {}) => event(thread, "thread.created", { title: thread, model: "claude-opus-5-5", effort: "high", system: "", ...extra });
export const started = (thread: string, callId: string, title: string, at = T0) => event(thread, "tool.started", { executionId: "x", callId, name: "run_command", input: {}, title, kind: "execute" }, at);

export function store(...frames: ServerFrame[]) {
  const s = createStore();
  for (const frame of frames) s.apply(frame);
  s.apply({ type: "synced", cursor });
  return s;
}

const spent = (promptTokens: number, outputTokens: number, costUsd: number | null) => ({ promptTokens, outputTokens, costUsd });
export const noPriceSpent = spent(5, 5, null);
export const activity: Activity = {
  machine: null,
  commands: { t1: { cores: 1.5, memoryBytes: 2 * 1024 ** 3 } },
  usage: [{ thread: "t1", provider: "anthropic", model: "claude-opus-5-5", today: spent(2_000_000, 40_000, 1.25), month: spent(9_000_000, 90_000, 6.5), projection: spent(27_000_000, 270_000, 19.5) }],
  pricesChecked: { anthropic: "2026-12-18" },
  rateLimits: [{ model: "claude-opus-5-5", status: 429, count: 2 }],
  hour: { cpuPercent: [], deskPercent: [], memoryPercent: [], loopP99Ms: [], inputDelayP95Ms: [], budgets: { loopP99Ms: 50, inputDelayP95Ms: 33 } },
};
