import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { codexReader } from "../../../src/import/readers/codex.ts";
import { readAll } from "./helpers.ts";

const scratch = mkdtempSync(join(tmpdir(), "desk-codex-test-"));
const home = join(scratch, "codex");
const MAIN = "019a0000-0000-7000-8000-000000000001";
const ARCHIVED = "019a0000-0000-7000-8000-000000000002";
const COMPRESSED = "019a0000-0000-7000-8000-000000000003";

// The .zst and the index are made here, so the fixture folder holds only text.
beforeAll(() => {
  cpSync(join(import.meta.dir, "..", "fixtures", "codex"), home, { recursive: true });
  const lines = [
    { timestamp: "2026-01-05T10:00:00Z", type: "session_meta", payload: { id: COMPRESSED, cwd: "/work/zst" } },
    { timestamp: "2026-01-05T10:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Compressed question" }] } },
  ];
  writeFileSync(join(home, "archived_sessions", `rollout-2026-01-05T10-00-00-${COMPRESSED}.jsonl.zst`), zstdCompressSync(lines.map((line) => JSON.stringify(line)).join("\n") + "\n"));
  const db = new Database(join(home, "state_5.sqlite"));
  db.run("CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, cwd TEXT)");
  db.run("INSERT INTO threads VALUES (?, 'Flaky upload test', '/work/api')", [MAIN]);
  db.close();
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("find counts the rollout files, plain and compressed, in both folders", async () => {
  expect(codexReader.find("/nowhere", { CODEX_HOME: home })).toEqual({ path: home, count: 3 });
  expect(codexReader.find("/nowhere", {})).toBeUndefined();
});

test("a session keeps the chat once, with calls paired to results and thinking attached", async () => {
  const { chats, problems } = await readAll(codexReader, home);
  const chat = chats.find((found) => found.id === MAIN)!;
  expect(chat).toMatchObject({ source: "codex", agent: "codex", title: "Flaky upload test", model: "model-c", cwd: "/work/api", createdAt: "2026-03-02T09:14:00.000Z", updatedAt: "2026-03-02T09:14:19.000Z" });

  const shape = chat.items.map((item) => (item.kind === "message" ? `${item.role}:${item.text.slice(0, 4)}` : item.kind === "call" ? `call:${item.name}` : `result:${item.call}:${item.status}`));
  expect(shape).toEqual([
    "system:Sand", "system:<env", "user:Fix ", "assistant:I wi", "call:shell", "result:call_1:completed",
    "assistant:", "call:apply_patch", "result:call_2:completed", "call:shell", "result:call_3:error", "call:web_search", "user:Than",
  ]);
  expect(chat.items[3]).toMatchObject({ thinking: "Run the test first." });
  expect(chat.items[4]).toMatchObject({ id: "call_1", input: '{"command":["npm","test"]}' });
  expect(chat.items[6]).toMatchObject({ thinking: "Patch it." });
  expect(chat.items[8]).toMatchObject({ output: "patched" });
  expect(chat.items[10]).toMatchObject({ output: "permission denied" });
  expect(chat.skipped).toEqual({ event_msg: 2, image: 1, compacted: 1, "future_item item": 1, token_count: 1 });
  expect(problems).toEqual([expect.objectContaining({ problem: "line is not valid JSON", line: 22 })]);
});

test("an archived session and a compressed one are read, titled by their first user line", async () => {
  const { chats } = await readAll(codexReader, home);
  expect(chats.map((chat) => [chat.id, chat.title]).sort((a, b) => a[0]!.localeCompare(b[0]!))).toEqual([
    [MAIN, "Flaky upload test"],
    [ARCHIVED, "An archived question"],
    [COMPRESSED, "Compressed question"],
  ]);
});

test("one file by its path reads without the index, and a missing folder reads nothing", async () => {
  const file = join(home, "archived_sessions", `rollout-2026-02-01T08-00-00-${ARCHIVED}.jsonl`);
  expect((await readAll(codexReader, file)).chats).toHaveLength(1);
  expect(await readAll(codexReader, join(scratch, "nothing"))).toEqual({ chats: [], problems: [] });
});

test("a fork keeps its own id, because its parent's session_meta comes second in the file", async () => {
  const root = join(scratch, "forks");
  mkdirSync(join(root, "sessions"), { recursive: true });
  const meta = (id: string, cwd: string) => JSON.stringify({ timestamp: "2026-01-01T00:00:00Z", type: "session_meta", payload: { id, cwd } });
  const user = (text: string) => JSON.stringify({ timestamp: "2026-01-01T00:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  writeFileSync(join(root, "sessions", "rollout-parent.jsonl"), [meta("parent", "/p"), user("question")].join("\n") + "\n");
  writeFileSync(join(root, "sessions", "rollout-fork.jsonl"), [meta("fork", "/f"), meta("parent", "/p"), user("question"), user("fork question")].join("\n") + "\n");
  const { chats } = await readAll(codexReader, root);
  expect(chats.map((chat) => [chat.id, chat.cwd]).sort()).toEqual([["fork", "/f"], ["parent", "/p"]]);
});

test("a symlinked folder is not entered, so nothing outside CODEX_HOME is read and a loop is harmless", async () => {
  const root = join(scratch, "linked");
  mkdirSync(join(root, "sessions"), { recursive: true });
  mkdirSync(join(scratch, "outside"));
  const rollout = JSON.stringify({ timestamp: "2026-01-01T00:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "q" }] } });
  writeFileSync(join(scratch, "outside", "rollout-outside.jsonl"), rollout + "\n");
  writeFileSync(join(root, "sessions", "rollout-inside.jsonl"), rollout + "\n");
  symlinkSync(join(scratch, "outside"), join(root, "sessions", "link"));
  symlinkSync(".", join(root, "sessions", "loop"));
  expect(codexReader.find("/nowhere", { CODEX_HOME: root })).toEqual({ path: root, count: 1 });
  const { chats } = await readAll(codexReader, root);
  expect(chats.map((chat) => chat.id)).toEqual(["rollout-inside"]);
});
