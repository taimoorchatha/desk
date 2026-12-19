// What one odd file or row may cost: itself, never the ones after it.
import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { MAX_CHAT_CHARS } from "../../../src/import/form.ts";
import { createdEvent } from "../../../src/import/events.ts";
import { claudeCodeReader } from "../../../src/import/readers/claude-code.ts";
import { codexReader } from "../../../src/import/readers/codex.ts";
import { kiroReader } from "../../../src/import/readers/kiro.ts";
import { piReader } from "../../../src/import/readers/pi.ts";
import { readAll } from "./helpers.ts";

const scratch = mkdtempSync(join(tmpdir(), "desk-bad-input-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const DEEP = "[".repeat(100_000) + "]".repeat(100_000);
const folder = (...parts: string[]) => {
  const path = mkdtempSync(join(scratch, "case-"));
  mkdirSync(join(path, ...parts), { recursive: true });
  return join(path, ...parts);
};

test("claude-code: a tool input nested 100,000 deep is replaced by a note", async () => {
  const dir = folder("projects", "-w");
  const session = (input: string) => `{"type":"user","uuid":"u","parentUuid":null,"message":{"role":"user","content":"q"}}\n{"type":"assistant","uuid":"a","parentUuid":"u","message":{"id":"m","role":"assistant","content":[{"type":"tool_use","id":"t","name":"X","input":${input}}]}}\n`;
  writeFileSync(join(dir, "a-deep.jsonl"), session(DEEP));
  writeFileSync(join(dir, "b-good.jsonl"), session("{}"));
  const { chats, problems } = await readAll(claudeCodeReader, join(dir, ".."));
  expect(chats.map((chat) => chat.id)).toEqual(["a-deep", "b-good"]);
  expect(chats[0]!.items[1]).toMatchObject({ kind: "call", input: '{"omitted":"nested over 1000 levels deep"}' });
  expect(problems).toEqual([]);
});

test("pi: a corrupt .gz is one problem naming the file, and the next session is read", async () => {
  const dir = folder("sessions", "--w--");
  writeFileSync(join(dir, "a.jsonl.gz"), "this is not gzip data");
  writeFileSync(join(dir, "b.jsonl"), `{"type":"session","version":3,"id":"good","timestamp":"2026-01-01T00:00:00Z","cwd":"/w"}\n{"type":"message","id":"e1","parentId":null,"message":{"role":"user","content":"q"}}\n`);
  const { chats, problems } = await readAll(piReader, join(dir, ".."));
  expect(chats.map((chat) => chat.id)).toEqual(["good"]);
  expect(problems).toEqual([expect.objectContaining({ file: join(dir, "a.jsonl.gz"), problem: expect.stringContaining("cannot read the file") })]);
});

test("codex: a corrupt .zst is one problem naming the file, and the next rollout is read", async () => {
  const dir = folder("sessions", "2026");
  writeFileSync(join(dir, "rollout-a.jsonl.zst"), "this is not zstd data");
  writeFileSync(join(dir, "rollout-b.jsonl"), `{"timestamp":"2026-01-01T00:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"q"}]}}\n`);
  const { chats, problems } = await readAll(codexReader, join(dir, "..", ".."));
  expect(chats.map((chat) => chat.id)).toEqual(["rollout-b"]);
  expect(problems).toEqual([expect.objectContaining({ file: join(dir, "rollout-a.jsonl.zst") })]);
});

test("kiro: a deep tool input does not stop the rows after it", async () => {
  const path = join(folder("db"), "data.sqlite3");
  const db = new Database(path);
  db.run("CREATE TABLE conversations (key TEXT PRIMARY KEY, value TEXT)");
  const value = (id: string, args: string) => `{"conversation_id":"${id}","history":[[{"content":{"Prompt":{"prompt":"q"}}},{"ToolUse":{"message_id":"m","content":"","tool_uses":[{"id":"t","name":"x","args":${args}}]}}]]}`;
  db.run("INSERT INTO conversations VALUES ('/a', ?), ('/b', ?)", [value("deep", DEEP), value("good", "{}")]);
  db.close();
  const { chats, problems } = await readAll(kiroReader, path);
  expect(chats.map((chat) => chat.id)).toEqual(["deep", "good"]);
  expect(problems).toEqual([]);
});

const HUGE = "A".repeat(17 * 1024 * 1024);

test("codex: a line over 16 MB is a problem with its line number", async () => {
  const dir = folder("sessions");
  const message = (text: string) => `{"timestamp":"2026-01-01T00:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"${text}"}]}}`;
  writeFileSync(join(dir, "rollout-x.jsonl"), [message("first"), message(HUGE), message("third")].join("\n") + "\n");
  const { chats, problems } = await readAll(codexReader, join(dir, ".."));
  expect(chats[0]!.items).toHaveLength(2);
  expect(problems).toEqual([{ problem: "line is over 16 MB", file: join(dir, "rollout-x.jsonl"), line: 2 }]);
});

test("pi: a line over 16 MB is a problem with its line number", async () => {
  const dir = folder("sessions", "--w--");
  writeFileSync(join(dir, "s.jsonl"), [
    `{"type":"session","version":3,"id":"s","timestamp":"2026-01-01T00:00:00Z","cwd":"/w"}`,
    `{"type":"message","id":"e1","parentId":null,"message":{"role":"user","content":"first"}}`,
    `{"type":"message","id":"e2","parentId":"e1","message":{"role":"assistant","content":"${HUGE}"}}`,
  ].join("\n") + "\n");
  const { problems } = await readAll(piReader, join(dir, ".."));
  expect(problems).toEqual([{ problem: "line is over 16 MB", file: join(dir, "s.jsonl"), line: 3 }]);
});

test("skipped reasons are fixed or short plain names, never the source's own text or a long list of them", async () => {
  const key = "sk-ant-api03-" + "Zx9".repeat(12);
  const dir = folder("sessions");
  const lines = [`{"timestamp":"2026-01-01T00:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"q"}]}}`, `{"type":"${key}","payload":{}}`];
  for (let i = 0; i < 2000; i++) lines.push(`{"type":"t${i}-${"x".repeat(500)}","payload":{}}`);
  for (const name of ["alpha", "beta", "gamma"]) lines.push(`{"type":"${name}","payload":{}}`);
  const many = Array.from({ length: 100 }, (_, i) => String.fromCharCode(97 + (i % 26)).repeat(1 + Math.floor(i / 26)));
  for (const name of many) lines.push(`{"type":"${name}","payload":{}}`);
  writeFileSync(join(dir, "rollout-x.jsonl"), lines.join("\n") + "\n");
  const { chats } = await readAll(codexReader, join(dir, ".."));
  const { skipped } = chats[0]!;
  expect(JSON.stringify(skipped)).not.toContain(key);
  expect(Object.keys(skipped).length).toBeLessThanOrEqual(50);
  expect(skipped.alpha).toBe(1);
  expect(Object.values(skipped).reduce((total, n) => total + n, 0)).toBe(1 + 2000 + 3 + 100);
});

test("a reader's chat has a short title, model and cwd and no made-up times, so thread.created stays small", async () => {
  const dir = folder("projects", "-w");
  writeFileSync(join(dir, "s.jsonl"), [
    JSON.stringify({ type: "summary", summary: "T".repeat(5 * 1024 * 1024), leafUuid: "a" }),
    JSON.stringify({ type: "user", uuid: "u", parentUuid: null, cwd: "C".repeat(100_000), timestamp: "the day after tomorrow", message: { role: "user", content: "q" } }),
    JSON.stringify({ type: "assistant", uuid: "a", parentUuid: "u", timestamp: "2026-01-01T00:00:01Z", message: { id: "m", role: "assistant", model: "M".repeat(100_000), content: [{ type: "text", text: "ok" }] } }),
  ].join("\n") + "\n");
  const { chats } = await readAll(claudeCodeReader, join(dir, ".."));
  const event = JSON.stringify(createdEvent({ ...chats[0]!, items: [] }, "t1", "b1"));
  expect(event.length).toBeLessThan(10_000);
  expect(chats[0]!.createdAt).toBeUndefined();
  expect(chats[0]!.items[0]!.at).toBeUndefined();
});

test("codex: a small .zst that unpacks past the chat limit gives a chat cut at it", async () => {
  const dir = folder("sessions");
  const line = `{"timestamp":"2026-01-01T00:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"${"A".repeat(1024 * 1024)}"}]}}\n`;
  const file = join(dir, "rollout-bomb.jsonl.zst");
  writeFileSync(file, zstdCompressSync(line.repeat(70)));
  const { chats } = await readAll(codexReader, join(dir, ".."));
  const chars = chats[0]!.items.reduce((total, item) => total + (item.kind === "message" ? item.text.length : 0), 0);
  expect(chars).toBeLessThanOrEqual(MAX_CHAT_CHARS);
  expect(chats[0]!.skipped).toEqual({ "over the chat limit": 6 });
});

test("pi: a .gz that unpacks past the source limit is read up to it, with a problem", async () => {
  const dir = folder("sessions", "--w--");
  const message = (i: number) => `{"type":"message","id":"e${i}","parentId":${i === 0 ? "null" : `"e${i - 1}"`},"message":{"role":"user","content":"${"A".repeat(1024 * 1024)}"}}`;
  const lines = [`{"type":"session","version":3,"id":"b","timestamp":"2026-01-01T00:00:00Z","cwd":"/w"}`, ...Array.from({ length: 270 }, (_, i) => message(i))];
  writeFileSync(join(dir, "s.jsonl.gz"), gzipSync(lines.join("\n") + "\n"));
  const { chats, problems } = await readAll(piReader, join(dir, ".."));
  expect(problems).toEqual([expect.objectContaining({ problem: "file is over 256 MB once unpacked, so the rest of it is not read" })]);
  expect(chats[0]!.skipped).toEqual({ "over the chat limit": expect.any(Number) });
}, 60_000);
