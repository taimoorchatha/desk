// Each ACP session/update read as desk's events.
import { expect, test } from "bun:test";
import { outputOf, readUpdate } from "../../src/agents/acp/updates.ts";

const text = (value: string) => ({ type: "content", content: { type: "text", text: value } });

test("an agent_message_chunk of text is text", () => {
  const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } };
  expect(readUpdate(update)).toEqual([{ type: "text", text: "Hello" }]);
});

test("empty text, an image chunk, and updates desk drops give nothing", () => {
  const dropped = ["agent_thought_chunk", "plan", "available_commands_update", "current_mode_update", "config_option_update", "session_info_update", "usage_update", "user_message_chunk", "_kiro.dev/x", "subagent_update"];
  expect(readUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } })).toEqual([]);
  expect(readUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "image", data: "AA==" } })).toEqual([]);
  for (const sessionUpdate of dropped) expect(readUpdate({ sessionUpdate, content: { type: "text", text: "x" } })).toEqual([]);
});

test("input that is not an update gives nothing", () => {
  for (const bad of [undefined, null, "text", 7, [], {}, { sessionUpdate: "tool_call" }, { sessionUpdate: "tool_call_update" }]) {
    expect(readUpdate(bad)).toEqual([]);
  }
});

test("a tool_call starts a call with its title, input and folders", () => {
  const update = { sessionUpdate: "tool_call", toolCallId: "c1", title: "Read a.ts", kind: "read", status: "pending", rawInput: { path: "/w/a.ts" }, locations: [{ path: "/w/a.ts", line: 3 }] };
  expect(readUpdate(update)).toEqual([{ type: "started", callId: "c1", title: "Read a.ts", kind: "read", rawKind: "read", input: { path: "/w/a.ts" }, locations: ["/w/a.ts"] }]);
});

test("ACP's ten kinds fold into desk's five, and an unknown or missing kind is other", () => {
  const folded = ["read", "edit", "search", "execute", "delete", "move", "fetch", "think", "switch_mode", "teleport", undefined].map((kind) => {
    const [started] = readUpdate({ sessionUpdate: "tool_call", toolCallId: "c", title: "t", kind });
    return started?.type === "started" ? started.kind : "none";
  });
  expect(folded).toEqual(["read", "edit", "search", "execute", "edit", "edit", "other", "other", "other", "other", "other"]);
});

test("a call that arrives already finished gives started and ended", () => {
  const events = readUpdate({ sessionUpdate: "tool_call", toolCallId: "c1", title: "ls", kind: "execute", status: "completed", content: [text("a.txt")] });
  expect(events.map((event) => event.type)).toEqual(["started", "ended"]);
});

test("a progress update gives only what it carries", () => {
  const update = { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "in_progress", title: "Run tests", locations: [{ path: "/w/t.ts" }] };
  expect(readUpdate(update)).toEqual([{ type: "updated", callId: "c1", title: "Run tests", locations: ["/w/t.ts"] }]);
  expect(readUpdate({ sessionUpdate: "tool_call_update", toolCallId: "c1", rawInput: { command: "ls" } })).toEqual([{ type: "updated", callId: "c1", input: { command: "ls" } }]);
});

test("completed ends the call with its text and each diff's path and new text, and rawOutput apart", () => {
  const update = {
    sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed",
    content: [text("done"), { type: "diff", path: "/w/a.ts", oldText: "one", newText: "two" }, { type: "terminal", terminalId: "t1" }],
    rawOutput: { exit: 0 },
  };
  expect(readUpdate(update)).toEqual([{ type: "ended", callId: "c1", status: "completed", content: "done\n/w/a.ts\ntwo", rawOutput: '{"exit":0}', display: { type: "diff", path: "/w/a.ts", before: "one", after: "two", line: 1 } }]);
  expect(outputOf(readUpdate(update)[0] as any)).toBe('done\n/w/a.ts\ntwo\n{"exit":0}');
});

test("failed ends the call as an error, and a new file's diff has no display", () => {
  const diff = { type: "diff", path: "/w/new.ts", oldText: null, newText: "x" };
  const [ended] = readUpdate({ sessionUpdate: "tool_call_update", toolCallId: "c2", status: "failed", content: [diff], rawOutput: "no space left" });
  expect(ended).toEqual({ type: "ended", callId: "c2", status: "error", content: "/w/new.ts\nx", rawOutput: "no space left" });
});

test("a long output keeps its start and end", () => {
  const long = `${"a".repeat(40_000)}${"z".repeat(40_000)}`;
  const [ended] = readUpdate({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed", rawOutput: long });
  const output = ended?.type === "ended" ? outputOf(ended) : "";
  expect(output).toContain("characters cut from the middle");
  expect([output.startsWith("a".repeat(100)), output.endsWith("z".repeat(100)), output.length <= 30_000]).toEqual([true, true, true]);
});

test("a kind named like an Object.prototype member is other", () => {
  for (const kind of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    const [started] = readUpdate({ sessionUpdate: "tool_call", toolCallId: "c", title: "t", kind });
    expect(started).toMatchObject({ kind: "other", rawKind: kind });
  }
});

test("a rawOutput that cannot be stringified is left out, not thrown", () => {
  const rawOutput = { toJSON: () => { throw new RangeError("Maximum call stack size exceeded."); } };
  const [ended] = readUpdate({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed", content: [text("ok")], rawOutput });
  expect(ended).toEqual({ type: "ended", callId: "c", status: "completed", content: "ok" });
});

const diffOf = (path: string, oldText: string, newText: string) => ({ type: "diff", path, oldText, newText });

test("content reported before the end is not lost: started and updated carry it, and an end without content has none", () => {
  const first = readUpdate({ sessionUpdate: "tool_call", toolCallId: "c", title: "Edit", kind: "edit", status: "in_progress", content: [diffOf("/w/a.ts", "one", "two")] });
  expect(first[0]).toMatchObject({ type: "started", content: "/w/a.ts\ntwo", display: { type: "diff", before: "one", after: "two" } });
  const progress = readUpdate({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "in_progress", content: [text("working")], rawOutput: "half" });
  expect(progress).toEqual([{ type: "updated", callId: "c", content: "working", rawOutput: "half" }]);
  const [ended] = readUpdate({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed" });
  expect(ended).toEqual({ type: "ended", callId: "c", status: "completed" });
});

test("a diff keeps only the changed lines and three of context, and a huge one is dropped", () => {
  const lines = Array.from({ length: 200 }, (_, n) => `line ${n}`);
  const changed = [...lines.slice(0, 100), "CHANGED", ...lines.slice(101)];
  const [small] = readUpdate({ sessionUpdate: "tool_call", toolCallId: "c", title: "t", status: "completed", content: [diffOf("/w/a.ts", lines.join("\n"), changed.join("\n"))] });
  expect(small).toMatchObject({ display: { before: "line 97\nline 98\nline 99\nline 100\nline 101\nline 102\nline 103", line: 98 } });
  const big = ["x".repeat(150_000), "y".repeat(150_000)];
  const [huge] = readUpdate({ sessionUpdate: "tool_call", toolCallId: "d", title: "t", status: "completed", content: [diffOf("/w/b.ts", big[0]!, big[1]!)] });
  expect((huge as { display?: unknown }).display).toBeUndefined();
});

test("content and rawOutput are each capped as desk caps tool output", () => {
  const [ended] = readUpdate({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed", content: [text("c".repeat(50_000))], rawOutput: "r".repeat(50_000) });
  const lengths = ended?.type === "ended" ? [ended.content?.length, ended.rawOutput?.length, outputOf(ended).length] : [];
  expect(lengths.every((length) => length !== undefined && length <= 30_000)).toBe(true);
  expect(lengths).toHaveLength(3);
});
