import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as realForeign from "../../../src/store/foreign.ts";
import { readAll } from "./helpers.ts";

// The reader's own queries, so the test can say that it never touched auth_kv.
const queries: string[] = [];
const realRows = realForeign.foreignRows; // taken before the mock replaces the module
mock.module("../../../src/store/foreign.ts", () => ({
  foreignRows: (path: string, sql: string) => {
    queries.push(sql);
    return realRows(path, sql);
  },
}));
const { kiroReader } = await import("../../../src/import/readers/kiro.ts");

const scratch = mkdtempSync(join(tmpdir(), "desk-kiro-test-"));
const home = join(scratch, "home");
const dbPath = join(home, "Library", "Application Support", "kiro-cli", "data.sqlite3");

const prompt = (text: string, timestamp?: string) => ({ additional_context: "", env_context: {}, content: { Prompt: { prompt: text } }, timestamp, images: null });
const toolResults = (id: string, status: string, blocks: unknown[]) => ({ content: { ToolUseResults: { tool_use_results: [{ tool_use_id: id, content: blocks, status }] } } });
const response = (content: string) => ({ Response: { message_id: "m1", content } });

const billing = {
  conversation_id: "conv-1",
  history: [
    [prompt("Why do retries double-charge?", "2026-03-02T09:14:00+00:00"), { ToolUse: { message_id: "m0", content: "Let me look.", tool_uses: [{ id: "tu1", name: "fs_read", orig_name: "fs_read", args: { path: "retry.ts" }, orig_args: {} }] } }],
    [toolResults("tu1", "Success", [{ Text: "function retry() {}" }, { Json: { lines: 1 } }]), { ToolUse: { message_id: "m1", content: "", tool_uses: [{ id: "tu2", name: "execute_bash", args: { command: "false" } }] } }],
    [toolResults("tu2", "Error", [{ Text: "exit 1" }]), response("It fails without a key.")],
    { weird: true },
  ],
  transcript: ["> Why do retries double-charge?"],
  latest_summary: "Earlier the owner asked about retries.",
  model_info: { model_name: "model-k", model_id: "model-k-id" },
  context_manager: { max_context_files_size: 150000, current_profile: "demo-reviewer", paths: [], hooks: {} },
};

beforeAll(() => {
  mkdirSync(join(home, "Library", "Application Support", "kiro-cli"), { recursive: true });
  const db = new Database(dbPath);
  db.run("CREATE TABLE conversations (key TEXT PRIMARY KEY, value TEXT)");
  db.run("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)");
  db.run("INSERT INTO auth_kv VALUES ('token', 'SECRET-TOKEN')");
  db.run("INSERT INTO conversations VALUES (?, ?)", ["/work/billing", JSON.stringify(billing)]);
  db.run("INSERT INTO conversations VALUES (?, ?)", ["/work/other", JSON.stringify({ history: [{ user: prompt("Hi"), assistant: response("Hello") }] })]);
  db.run("INSERT INTO conversations VALUES (?, ?)", ["/work/broken", "{not json"]);
  db.run("INSERT INTO conversations VALUES (?, ?)", ["/work/unreadable", JSON.stringify({ history: [{ weird: true }] })]);
  db.run("INSERT INTO conversations VALUES (?, ?)", ["/work/empty", JSON.stringify({ history: [] })]);
  db.close();
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("find counts the conversation rows, and finds nothing where there is no database", () => {
  expect(kiroReader.find(home, {})).toEqual({ path: dbPath, count: 5 });
  expect(kiroReader.find(join(scratch, "nowhere"), {})).toBeUndefined();
});

test("a folder's row is one chat with tool uses paired to their results", async () => {
  const { chats } = await readAll(kiroReader, dbPath);
  const chat = chats.find((found) => found.id === "conv-1")!;
  expect(chat).toMatchObject({ source: "kiro", cwd: "/work/billing", title: "Why do retries double-charge?", model: "model-k-id", createdAt: "2026-03-02T09:14:00+00:00" });
  const shape = chat.items.map((item) => (item.kind === "message" ? `${item.role}:${item.text.slice(0, 6)}` : item.kind === "call" ? `call:${item.id}:${item.name}` : `result:${item.call}:${item.status}`));
  expect(shape).toEqual(["system:Summar", "user:Why do", "assistant:Let me", "call:tu1:fs_read", "result:tu1:completed", "call:tu2:execute_bash", "result:tu2:error", "assistant:It fai"]);
  expect(chat.items[3]).toMatchObject({ input: '{"path":"retry.ts"}' });
  expect(chat.items[4]).toMatchObject({ output: 'function retry() {}\n{"lines":1}' });
  expect(chat.skipped).toEqual({ "unknown history entry": 1, "transcript copy": 1 });
});

test("a chat names the named agent it ran as, or Kiro alone when the row has none (#142)", async () => {
  const { chats } = await readAll(kiroReader, dbPath);
  expect(chats.map((chat) => [chat.cwd, chat.agent]).sort()).toEqual([
    ["/work/billing", "kiro:demo-reviewer"],
    ["/work/other", "kiro"],
  ]);
});

test("a row that is not JSON or has no readable entry is a problem, an empty one is no chat, and auth_kv is never queried", async () => {
  queries.length = 0;
  const { chats, problems } = await readAll(kiroReader, dbPath);
  expect(chats.map((chat) => chat.cwd).sort()).toEqual(["/work/billing", "/work/other"]);
  expect(problems).toEqual([
    { problem: "conversation /work/broken: the value is not valid JSON", file: dbPath },
    { problem: "conversation /work/unreadable: none of its history entries could be read", file: dbPath },
  ]);
  expect(queries).toEqual(["SELECT key, value FROM conversations"]);
  expect(JSON.stringify(chats)).not.toContain("SECRET-TOKEN");
});

test("a file that is not a database is a problem, not a crash", async () => {
  const { chats, problems } = await readAll(kiroReader, join(scratch, "home"));
  expect(chats).toEqual([]);
  expect(problems).toHaveLength(1);
  expect(problems[0]!.problem).toStartWith("cannot read the database");
});
