import { expect, test } from "bun:test";
import { checkLine, headerLine, tidyChat, tidyFields, type ImportedChat, type ImportedItem } from "../../src/import/form.ts";

test("a good message line is accepted and unknown fields are stripped", () => {
  const result = checkLine({ type: "message", chat: "c1", role: "user", text: "hi", future_field: 1 });
  expect(result).toEqual({ line: { type: "message", chat: "c1", role: "user", text: "hi" } });
});

test("a bad field names the field", () => {
  expect(checkLine({ type: "message", chat: "c1", role: "robot", text: "hi" })).toEqual({
    problem: expect.stringContaining("role"),
  });
  expect(checkLine({ type: "message", chat: "c1", role: "user", text: "hi", at: "last week" })).toEqual({
    problem: expect.stringContaining("at: not an ISO 8601 time"),
  });
});

test("an unknown type is counted, not a problem", () => {
  expect(checkLine({ type: "reaction", chat: "c1" })).toEqual({ unknownType: true });
  // Names from Object.prototype must not slip into the schema lookup.
  expect(checkLine({ type: "constructor" })).toEqual({ unknownType: true });
});

test("lines that are not objects, or have no type, are problems", () => {
  expect(checkLine([1, 2])).toEqual({ problem: "line is not a JSON object" });
  expect(checkLine(null)).toEqual({ problem: "line is not a JSON object" });
  expect(checkLine({ chat: "c1" })).toEqual({ problem: "line has no type" });
  expect(checkLine({ type: 7 })).toEqual({ problem: "line has no type" });
});

test("a call keeps any JSON as its input and a result needs a status", () => {
  expect(checkLine({ type: "call", chat: "c", id: "k", name: "read_file", input: { path: "a" } })).toHaveProperty("line");
  expect(checkLine({ type: "result", chat: "c", call: "k", output: "x" })).toEqual({
    problem: expect.stringContaining("status"),
  });
});

test("an attachment needs a path or base64", () => {
  const base = { type: "attachment", chat: "c", message: "m1", name: "a.png", mime: "image/png" };
  expect(checkLine(base)).toEqual({ problem: "needs a path or base64" });
  expect(checkLine({ ...base, path: "files/a.png" })).toHaveProperty("line");
});

test("the header accepts version 1 only", () => {
  expect(headerLine.safeParse({ desk_import: 1, source: "work-harness" }).success).toBe(true);
  expect(headerLine.safeParse({ desk_import: 2, source: "work-harness" }).success).toBe(false);
  expect(headerLine.safeParse({ desk_import: 1 }).success).toBe(false);
});

test("only real ISO 8601 times are accepted", () => {
  const timeOk = (at: string) => "line" in checkLine({ type: "message", chat: "c", role: "user", text: "t", at });
  for (const good of ["2026-03-02", "2026-03-02T09:14:00Z", "2026-03-02T09:14:00.123+05:30", "2026-03-02T09:14:00"]) {
    expect(timeOk(good)).toBe(true);
  }
  for (const bad of ["1", "0", "1 2 3", "x 2026", "12/25/2026", "March 2, 2026", "2026-03-02 09:14", `2026-03-02T${"0".repeat(100)}Z`]) {
    expect(timeOk(bad)).toBe(false);
  }
});

test("tidyFields cuts long display fields and drops bad times, and says so", () => {
  const line: Record<string, unknown> = { type: "chat", id: "a", title: "t".repeat(510), cwd: "/ok", created_at: "last week", updated_at: "2026-03-02" };
  expect(tidyFields(line)).toEqual(["title is cut to 500 characters", "created_at is not an ISO 8601 time, so it is left out"]);
  expect(line).toEqual({ type: "chat", id: "a", title: "t".repeat(500), cwd: "/ok", updated_at: "2026-03-02" });
});

test("tidyFields leaves a line that is not an object alone", () => {
  expect(tidyFields([1, 2])).toEqual([]);
  expect(tidyFields(null)).toEqual([]);
});

test("tidyChat cuts the display fields and leaves out bad times, on the chat and its items", () => {
  const chat: ImportedChat = {
    source: "x", id: "c", title: "T".repeat(600), model: "M".repeat(300), cwd: "C".repeat(5000),
    createdAt: "the day after tomorrow", updatedAt: "2026-03-02T09:14:00+00:00", skipped: {},
    items: [
      { kind: "message", role: "user", text: "hi", at: "not a time", id: "i".repeat(300), model: "M".repeat(300) },
      { kind: "call", id: "c".repeat(300), name: "n".repeat(300), input: "{}", at: "2026-03-02" },
      { kind: "result", call: "c".repeat(300), status: "completed", output: "" },
    ],
  };
  tidyChat(chat);
  expect([chat.title!.length, chat.model!.length, chat.cwd!.length]).toEqual([500, 200, 4096]);
  expect([chat.createdAt, chat.updatedAt]).toEqual([undefined, "2026-03-02T09:14:00+00:00"]);
  const [message, call, result] = chat.items as [Extract<ImportedItem, { kind: "message" }>, Extract<ImportedItem, { kind: "call" }>, Extract<ImportedItem, { kind: "result" }>];
  expect([message.at, message.id!.length, message.model!.length]).toEqual([undefined, 200, 200]);
  expect([call.at, call.id.length, call.name.length, result.call.length]).toEqual(["2026-03-02", 200, 200, 200]);
});
