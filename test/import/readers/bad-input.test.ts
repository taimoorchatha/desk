// What one odd file or row may cost: itself, never the ones after it.
import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
