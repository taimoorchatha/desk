// Invariant 3: YOLO never enters a request. The same thread with and without
// mode events must build the same bytes.
import { expect, test } from "bun:test";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

function conversation(withModes: boolean) {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const append = (type: string, data: unknown, parent?: string) => appendEvent(db, "node-a", clock, { thread: "t1", type, data, parent });
  const setMode = (data: unknown) => withModes && append("perm.mode_changed", data);

  append("thread.created", { title: "T", model: "claude-opus-5-5", effort: "high", system: "Be brief." });
  setMode({ mode: "yolo", by: "owner", capTokens: 1000 });
  const question = append("msg.user", { text: "list files", clientId: "c1" });
  append("execution.started", { executionId: "e1" });
  const call = { type: "tool_use", id: "call1", name: "list_files", input: {} };
  const asked = append("msg.assistant", { executionId: "e1", model: "m", content: [call], stopReason: "tool_use", usage }, question.id);
  setMode({ mode: "yolo_network", by: "owner", pinned: true });
  append("tool.ended", { executionId: "e1", callId: "call1", status: "completed", output: "a.txt", ms: 1 }, asked.id);
  setMode({ mode: "default", by: "cap" });
  append("execution.ended", { executionId: "e1", outcome: "done" });
  append("msg.user", { text: "thanks", clientId: "c2" });
  return JSON.stringify(buildRequest(threadEvents(db, "t1"), { maxTokens: 1000 }));
}

test("mode events leave the request's bytes unchanged", () => {
  expect(conversation(true)).toBe(conversation(false));
});
