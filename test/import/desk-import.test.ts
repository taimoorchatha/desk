import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { MAX_CHAT_ITEMS, type ImportedChat, type ReadProblem } from "../../src/import/form.ts";
import { deskImportReader } from "../../src/import/readers/desk-import.ts";

const fixtures = join(import.meta.dir, "fixtures", "desk-import");
const scratch = mkdtempSync(join(tmpdir(), "desk-import-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const HEADER = '{"desk_import":1,"source":"s"}';

async function readAll(path: string, signal?: AbortSignal) {
  const chats: ImportedChat[] = [];
  const problems: ReadProblem[] = [];
  for await (const found of deskImportReader.read(path, { signal })) {
    if ("problem" in found) problems.push(found);
    else chats.push(found);
  }
  return { chats, problems };
}

function writeLines(name: string, lines: string[]): string {
  const path = join(scratch, name);
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

test("the work-harness fixture reads as two chats with calls, results and an attachment", async () => {
  const { chats, problems } = await readAll(join(fixtures, "work-harness.jsonl"));
  expect(problems).toEqual([]);
  expect(chats.map((chat) => chat.id)).toEqual(["ws-0412", "ws-0413"]);

  const first = chats[0]!;
  expect(first).toMatchObject({ source: "work-harness", title: "Billing retries", model: "model-a", cwd: "/home/me/billing" });
  expect(first.items.map((item) => item.kind)).toEqual(["message", "message", "call", "result", "message"]);
  expect(first.items[2]).toEqual({ kind: "call", id: "c1", name: "read_file", input: '{"path":"src/retry.ts"}' });
  expect(first.items[1]).toMatchObject({ thinking: "The handler may retry after a timeout.", model: "model-a" });
  expect(first.items[0]).toMatchObject({
    files: [{ name: "error.png", mime: "image/png", from: { path: join(fixtures, "files", "error.png") } }],
  });
});

test("an unknown line type is counted on its chat and skipped", async () => {
  const { chats } = await readAll(join(fixtures, "work-harness.jsonl"));
  expect(chats[1]!.skipped).toEqual({ "unknown line type": 1 });
  expect(chats[1]!.items).toHaveLength(2);
});

test("a bad line is a problem with its line number, and the chat survives", async () => {
  const path = writeLines("bad.jsonl", [
    HEADER,
    '{"type":"chat","id":"a"}',
    '{"type":"message","chat":"a","role":"user","text":"one"}',
    "{not json",
    '{"type":"message","chat":"a","role":"wizard","text":"two"}',
    '{"type":"message","chat":"a","role":"assistant","text":"three"}',
  ]);
  const { chats, problems } = await readAll(path);
  expect(problems.map((p) => p.line)).toEqual([4, 5]);
  expect(problems[0]).toMatchObject({ problem: "line is not valid JSON", file: path });
  expect(problems[1]!.problem).toContain("role");
  expect(chats[0]!.items.map((item) => (item as { text: string }).text)).toEqual(["one", "three"]);
});

test("a file with no header, an empty file and a missing file give one problem", async () => {
  const noHeader = await readAll(writeLines("noheader.jsonl", ['{"type":"chat","id":"a"}']));
  expect(noHeader.chats).toEqual([]);
  expect(noHeader.problems).toHaveLength(1);
  expect(noHeader.problems[0]).toMatchObject({ line: 1 });

  const newer = await readAll(writeLines("v2.jsonl", ['{"desk_import":2,"source":"s"}']));
  expect(newer.problems[0]!.problem).toContain("version 1");

  const empty = await readAll(writeLines("empty.jsonl", []));
  expect(empty).toEqual({ chats: [], problems: [] });

  const missing = await readAll(join(scratch, "nope.jsonl"));
  expect(missing.problems[0]!.problem).toContain("cannot read the file");
});

test("lines that stray from their chat are left out with a problem", async () => {
  const path = writeLines("stray.jsonl", [
    HEADER,
    '{"type":"message","chat":"a","role":"user","text":"too early"}',
    '{"type":"chat","id":"a"}',
    '{"type":"message","chat":"b","role":"user","text":"wrong chat"}',
    '{"type":"chat","id":"a"}',
    '{"type":"message","chat":"a","role":"user","text":"dup chat line"}',
  ]);
  const { chats, problems } = await readAll(path);
  expect(problems.map((p) => p.line)).toEqual([2, 4, 5]);
  expect(chats).toHaveLength(1);
  expect(chats[0]!.items).toEqual([]);
});

test("a memory line belongs to no chat: anywhere after the header it is checked, never a chat's item", async () => {
  const path = writeLines("memories.jsonl", [
    HEADER,
    '{"type":"memory","id":"mem-0a1b2c","text":"Tests run with bun test.","scope":"owner"}',
    '{"type":"chat","id":"a"}',
    '{"type":"message","chat":"a","role":"user","text":"one"}',
    '{"type":"memory","id":"mem-0a1b2d","text":"Deploys go through staging.","scope":{"folder":"/code/desk"},"saved_at":"2026-12-01T10:00:00.000Z","by":{"owner":true}}',
    '{"type":"memory","id":"not-a-memory-id","text":"x","scope":"owner"}',
    '{"type":"message","chat":"a","role":"assistant","text":"two"}',
  ]);
  const { chats, problems } = await readAll(path);
  expect(problems).toEqual([{ problem: "id: not a desk memory id (mem- and 6 hex digits)", file: path, line: 6 }]);
  expect(chats).toHaveLength(1);
  expect(chats[0]!.items.map((item) => item.kind === "message" && item.text)).toEqual(["one", "two"]);
  expect(chats[0]!.skipped).toEqual({});
});

test("an aborted read stops before yielding anything more", async () => {
  const controller = new AbortController();
  controller.abort();
  const { chats } = await readAll(join(fixtures, "work-harness.jsonl"), controller.signal);
  expect(chats).toEqual([]);
});

test("it is a desk-import reader with no default location", () => {
  expect(deskImportReader.id).toBe("desk-import");
  expect(deskImportReader.find("/nowhere", {})).toBeUndefined();
});

test("a line over 16 MB is a problem and the next line still reads", async () => {
  const path = join(scratch, "huge.jsonl");
  const huge = "x".repeat(16 * 1024 * 1024 + 1);
  writeFileSync(path, [HEADER, '{"type":"chat","id":"a"}', huge, '{"type":"message","chat":"a","role":"user","text":"after"}'].join("\n"));
  const { chats, problems } = await readAll(path);
  expect(problems).toMatchObject([{ problem: "line is over 16 MB", line: 3 }]);
  expect(chats[0]!.items).toHaveLength(1);
});

test("a chat with a 510-character title keeps its messages; the title is cut", async () => {
  const path = writeLines("long-title.jsonl", [
    HEADER,
    JSON.stringify({ type: "chat", id: "a", title: "T".repeat(510) }),
    '{"type":"message","chat":"a","role":"user","text":"one"}',
    '{"type":"message","chat":"a","role":"assistant","text":"two"}',
  ]);
  const { chats, problems } = await readAll(path);
  expect(chats.map((chat) => chat.items.length)).toEqual([2]);
  expect(chats[0]!.title).toBe("T".repeat(500));
  expect(problems).toMatchObject([{ problem: "title is cut to 500 characters", line: 2 }]);
});

test("a message with a time that is not ISO 8601 keeps its text and loses the time", async () => {
  const path = writeLines("bad-time.jsonl", [
    '{"desk_import":1,"source":"s","exported_at":"yesterday"}',
    '{"type":"chat","id":"a","created_at":"12/25/2026"}',
    '{"type":"message","chat":"a","role":"user","text":"one","at":"1"}',
  ]);
  const { chats, problems } = await readAll(path);
  expect(problems.map((p) => p.line)).toEqual([1, 2, 3]);
  expect(chats[0]!.createdAt).toBeUndefined();
  expect(chats[0]!.items).toMatchObject([{ kind: "message", text: "one", at: undefined }]);
});

test("a chat line that fails its check closes the open chat and takes its own lines with it", async () => {
  const path = writeLines("dup-invalid.jsonl", [
    HEADER,
    '{"type":"chat","id":"a","title":"First"}',
    '{"type":"message","chat":"a","role":"user","text":"first"}',
    '{"type":"chat","id":"a","model":7}',
    '{"type":"message","chat":"a","role":"user","text":"second"}',
    '{"type":"chat","id":"b"}',
    '{"type":"message","chat":"b","role":"user","text":"third"}',
  ]);
  const { chats, problems } = await readAll(path);
  expect(chats.map((chat) => [chat.id, chat.items.map((item) => (item as { text: string }).text)])).toEqual([
    ["a", ["first"]],
    ["b", ["third"]],
  ]);
  expect(problems).toMatchObject([{ line: 4, problem: expect.stringContaining("left out") }]);
});

test("a chat line with no id leaves its messages out with one problem", async () => {
  const path = writeLines("no-id.jsonl", [HEADER, '{"type":"chat","title":"x"}', '{"type":"message","chat":"a","role":"user","text":"one"}', '{"type":"message","chat":"a","role":"user","text":"two"}']);
  const { chats, problems } = await readAll(path);
  expect(chats).toEqual([]);
  expect(problems.map((p) => p.line)).toEqual([2]);
});

test("a path that is not a regular file is one problem, not a read", async () => {
  const { chats, problems } = await readAll(scratch);
  expect(chats).toEqual([]);
  expect(problems).toMatchObject([{ problem: "cannot read the file: it is not a regular file" }]);
});

test("an abort inside one endless line stops the read and yields no half-read chat", async () => {
  const head = Buffer.from(`${HEADER}\n{"type":"chat","id":"a"}\n`);
  const endless = Buffer.alloc(100 * 1024 * 1024, "x");
  const path = join(scratch, "endless.jsonl.gz");
  writeFileSync(path, gzipSync(Buffer.concat([head, endless]), { level: 1 }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const start = performance.now();
  const { chats } = await readAll(path, controller.signal);
  expect(chats).toEqual([]);
  expect(performance.now() - start).toBeLessThan(1000);
}, 60_000);

test("a call input nested 100,000 deep is one problem on its line; the chats around it survive", async () => {
  const deep = "[".repeat(100_000) + "]".repeat(100_000);
  const path = writeLines("deep.jsonl", [
    HEADER,
    '{"type":"chat","id":"a"}',
    '{"type":"message","chat":"a","role":"user","text":"before"}',
    `{"type":"call","chat":"a","id":"c1","name":"x","input":${deep}}`,
    '{"type":"chat","id":"b"}',
    '{"type":"message","chat":"b","role":"user","text":"after"}',
  ]);
  const { chats, problems } = await readAll(path);
  expect(chats.map((chat) => [chat.id, chat.items.length])).toEqual([["a", 1], ["b", 1]]);
  expect(problems).toMatchObject([{ line: 4, problem: expect.stringContaining("nested over 1000 levels") }]);
}, 20_000);

test("an input nested 1,000 deep is kept and 1,001 deep is not", async () => {
  const nested = (depth: number) => "[".repeat(depth) + "]".repeat(depth);
  const call = (id: string, depth: number) => `{"type":"call","chat":"a","id":"${id}","name":"x","input":${nested(depth)}}`;
  const path = writeLines("limit.jsonl", [HEADER, '{"type":"chat","id":"a"}', call("c1", 1000), call("c2", 1001)]);
  const { chats, problems } = await readAll(path);
  expect(chats[0]!.items.map((item) => (item as { id: string }).id)).toEqual(["c1"]);
  expect(problems.map((p) => p.line)).toEqual([4]);
});

test("a chat past the item limit is cut there, counted, and reported once", async () => {
  const message = '{"type":"message","chat":"a","role":"user","text":"m"}';
  const lines = [HEADER, '{"type":"chat","id":"a"}', ...Array(MAX_CHAT_ITEMS + 2).fill(message), '{"type":"chat","id":"b"}', message.replace('"a"', '"b"')];
  const { chats, problems } = await readAll(writeLines("many.jsonl", lines));
  expect(chats.map((chat) => chat.items.length)).toEqual([MAX_CHAT_ITEMS, 1]);
  expect(chats[0]!.skipped).toEqual({ "over the chat limit": 2 });
  expect(problems).toMatchObject([{ line: 2 + MAX_CHAT_ITEMS + 1, problem: expect.stringContaining("over its limit") }]);
}, 30_000);

test("a chat past the character limit stops taking text, attachment data included", async () => {
  const big = (id: string) => JSON.stringify({ type: "message", chat: "a", id, role: "user", text: "x".repeat(15_000_000) });
  const lines = [HEADER, '{"type":"chat","id":"a"}', ...["m1", "m2", "m3", "m4", "m5"].map(big)];
  lines.push('{"type":"attachment","chat":"a","message":"m1","name":"a.png","base64":"QUJD"}');
  const { chats, problems } = await readAll(writeLines("heavy.jsonl", lines));
  expect(chats[0]!.items).toHaveLength(4);
  expect(chats[0]!.skipped).toEqual({ "over the chat limit": 2 });
  expect(problems.map((p) => p.line)).toEqual([7]);
}, 30_000);

// A desk exports records of several sources in one file (decision 10).
test("a chat line's own source overrides the header's, and a repeated chat is one with the same source and id", async () => {
  const path = writeLines("sources.jsonl", [
    HEADER,
    '{"type":"chat","source":"harness-one","id":"1"}',
    '{"type":"message","chat":"1","role":"user","text":"alpha"}',
    '{"type":"chat","source":"harness-two","id":"1"}',
    '{"type":"message","chat":"1","role":"user","text":"beta"}',
    '{"type":"chat","id":"1"}',
    '{"type":"chat","source":"harness-two","id":"1"}',
  ]);
  const { chats, problems } = await readAll(path);
  expect(chats.map(({ source, id, items }) => [source, id, items.length])).toEqual([
    ["harness-one", "1", 1],
    ["harness-two", "1", 1],
    ["s", "1", 0],
  ]);
  expect(problems).toEqual([{ problem: "chat id 1 of harness-two appears twice; the second one and its lines are left out", file: path, line: 7 }]);
});
