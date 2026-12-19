// Which chats Activity lists, and what each is doing (docs/spec/pool.md, "Activity").
import { expect, test } from "bun:test";
import { chatRows, serviceRows } from "../../src/web/packages/activity/rows.ts";
import { activity, created, event, started, store, T0 } from "./activity-kit.tsx";

test("a running chat shows what it is doing, its cores, tokens and cost; an idle one is left out", () => {
  const s = store(created("t1"), event("t1", "execution.started", { executionId: "x" }), started("t1", "c1", "run bun test"), created("idle"));
  const state = s.get();
  state.threads.get("t1")!.running = true;
  const [row, ...rest] = chatRows(state, activity);
  expect(rest).toEqual([]);
  expect(row).toMatchObject({ thread: "t1", state: "running a command", kind: "chat", cores: 1.5, promptToday: 2_000_000, costToday: 1.25, costMonth: 6.5, model: "claude-opus-5-5", provider: "anthropic" });
});

test("a chat with a question waiting says so, and a subtask or peer's work says whose it is", () => {
  const s = store(
    created("t1"),
    created("t2", { branch: { chat: "t1", from: "t1", after: null, through: "e", how: "subtask" } }),
    event("t1", "execution.started", { executionId: "x" }),
    event("t1", "perm.asked", { executionId: "x", callId: "c", askId: "a1", tool: "run_command", reason: "", summary: "rm", asks: [] }),
    event("t2", "execution.started", { executionId: "y", peer: { message: "m", kind: "send", sender: "Chat A", origin: "x", originThread: "t0", hops: 1 } }),
  );
  s.get().threads.get("t1")!.running = true;
  s.get().threads.get("t2")!.running = true;
  const rows = Object.fromEntries(chatRows(s.get(), null).map((row) => [row.thread, row]));
  expect(rows.t1).toMatchObject({ state: "waiting for you", costToday: null });
  expect(rows.t2).toMatchObject({ state: "thinking", kind: "subtask", forChat: "Chat A" });
});

test("a command running over a minute is a service, and a shorter one isn't", () => {
  const s = store(created("t1"), started("t1", "c1", "bun run dev", T0), started("t1", "c2", "bun test", T0 + 4.5 * 60_000));
  s.get().threads.get("t1")!.running = true;
  const rows = serviceRows(s.get(), activity, T0 + 5 * 60_000);
  expect(rows).toEqual([{ thread: "t1", label: "t1", command: "bun run dev", runningMs: 5 * 60_000, cores: 1.5, memoryBytes: 2 * 1024 ** 3 }]);
});

test("an idle chat's log is never read, so a long history costs Activity nothing", () => {
  const s = store(created("idle"), created("busy"), event("busy", "execution.started", { executionId: "x" }));
  const state = s.get();
  state.threads.get("busy")!.running = true;
  let readsOfIdle = 0;
  const events = state.events.get("idle")!;
  state.events.set("idle", new Proxy(events, { get: (target, key, receiver) => (key === Symbol.iterator && readsOfIdle++, Reflect.get(target, key, receiver)) }));
  expect(chatRows(state, null).map((row) => row.thread)).toEqual(["busy"]);
  expect(serviceRows(state, null, T0)).toEqual([]);
  expect(readsOfIdle).toBe(0);
});

test("the fake model's usage is labelled fake, not anthropic", () => {
  const s = store(created("t1", { model: "fake" }));
  s.get().threads.get("t1")!.running = true;
  expect(chatRows(s.get(), null)[0]!.provider).toBe("fake");
});
