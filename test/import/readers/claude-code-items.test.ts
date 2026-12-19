import { expect, test } from "bun:test";
import type { ImportedChat } from "../../../src/import/form.ts";
import { assistantItems, mergeReplies, userItems, type Rec } from "../../../src/import/readers/claude-code-items.ts";
import { count, finishChat, titleFrom } from "../../../src/import/readers/shared.ts";

const chat = (): ImportedChat => ({ source: "claude-code", id: "s", items: [], skipped: {} });
const reply = (blocks: unknown[], id = "msg_1"): Rec => ({ type: "assistant", uuid: `u-${blocks.length}`, message: { id, content: blocks } });

test("records of one reply merge, and a different reply stays apart", () => {
  const groups = mergeReplies([reply([{ type: "text" }]), reply([{}, {}]), reply([{}, {}, {}], "msg_2"), { type: "user", message: { content: "hi" } }]);
  expect(groups.map((group) => group.length)).toEqual([2, 1, 1]);
});

test("an assistant reply gives its message first, then its calls, with unknown blocks counted", () => {
  const skipped = chat();
  const items = assistantItems([reply([{ type: "thinking", thinking: "hm" }, { type: "text", text: "ok" }, { type: "tool_use", id: "t1", name: "Read", input: { a: 1 } }, { type: "server_tool_use" }])], skipped);
  expect(items).toEqual([
    { kind: "message", role: "assistant", text: "ok", at: undefined, id: "msg_1", model: undefined, thinking: "hm" },
    { kind: "call", id: "t1", name: "Read", input: '{"a":1}', at: undefined },
  ]);
  expect(skipped.skipped).toEqual({ "server_tool_use block": 1 });
});

test("a user record with a result and then text keeps them in order", () => {
  const record = { type: "user", uuid: "u", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "out" }, { type: "image" }] }, { type: "text", text: "next" }] } };
  expect(userItems(record, chat())).toEqual([
    { kind: "result", call: "t1", status: "completed", output: "out\n[image block]", at: undefined },
    { kind: "message", role: "user", text: "next", at: undefined, id: "u" },
  ]);
});

test("the shared helpers count, title and cap", () => {
  const skipped: Record<string, number> = {};
  count(skipped, "x");
  count(skipped, "x");
  expect(skipped).toEqual({ x: 2 });
  expect(titleFrom("\n  Fix it  \nmore")).toBe("Fix it");
  expect(titleFrom("a".repeat(100))).toHaveLength(80);
  expect(titleFrom("  ")).toBeUndefined();
  const big = chat();
  big.items = Array.from({ length: 100_002 }, () => ({ kind: "message", role: "user", text: "" }));
  finishChat(big);
  expect(big.items).toHaveLength(100_000);
  expect(big.skipped).toEqual({ "over the chat limit": 2 });
});

test("a chat is cut where its characters pass the limit, with the rest counted", () => {
  const big = chat();
  const megabyte = "A".repeat(1024 * 1024);
  big.items = Array.from({ length: 70 }, () => ({ kind: "message", role: "user", text: megabyte }));
  finishChat(big);
  expect(big.items).toHaveLength(64);
  expect(big.skipped).toEqual({ "over the chat limit": 6 });
});
