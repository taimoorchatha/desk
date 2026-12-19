import { expect, test } from "bun:test";
import { join } from "node:path";
import { claudeCodeReader } from "../../../src/import/readers/claude-code.ts";
import { readAll } from "./helpers.ts";

const config = join(import.meta.dir, "..", "fixtures", "claude-code");
const projects = join(config, "projects");

test("find counts the session files and leaves out the set-aside copies", () => {
  expect(claudeCodeReader.find("/nowhere", { CLAUDE_CONFIG_DIR: config })).toEqual({ path: projects, count: 2 });
  expect(claudeCodeReader.find("/nowhere", {})).toBeUndefined();
});

test("a session is the chain up parentUuid, with a split reply merged into one", async () => {
  const { chats, problems } = await readAll(claudeCodeReader, projects);
  const chat = chats.find((found) => found.id === "11111111-aaaa-4aaa-8aaa-000000000001")!;
  expect(chat).toMatchObject({ source: "claude-code", title: "Fix the retry handler", model: "model-a", cwd: "/work/demo", createdAt: "2026-03-02T09:14:01.000Z", updatedAt: "2026-03-02T09:14:13.000Z" });
  expect(chat.items.map((item) => item.kind + ":" + ("role" in item ? item.role : "name" in item ? item.name : item.call))).toEqual([
    "message:user", "message:assistant", "call:Read", "result:toolu_1", "message:assistant", "call:Bash", "result:toolu_2", "message:user", "message:assistant",
  ]);
  expect(chat.items[1]).toMatchObject({ text: "Let me read the retry handler.", thinking: "Look at the handler.", id: "msg_1" });
  expect(chat.items[2]).toMatchObject({ id: "toolu_1", input: '{"file_path":"src/retry.ts"}' });
  expect(chat.items[3]).toMatchObject({ status: "completed", output: "export function retry() {}" });
  expect(chat.items[6]).toMatchObject({ status: "error", output: "exit 1" });
  expect(chat.items[7]).toMatchObject({ text: "What does this look like?", files: [{ name: "image", mime: "image/png", from: { base64: "iVBORw0KGgo=" } }] });
  expect(JSON.stringify(chat.items)).not.toContain("abandoned");
  expect(JSON.stringify(chat.items)).not.toContain("subagent chatter");
  expect(chat.skipped).toEqual({ "meta record": 1, "file-history-snapshot": 1, branch: 1, sidechain: 1, "unknown record": 1 });
  expect(problems).toEqual([expect.objectContaining({ problem: "line is not a JSON record with a type", line: 15 })]);
});

test("a compaction keeps the chat whole, with its summary as a system note, and the title is the first user line", async () => {
  const { chats } = await readAll(claudeCodeReader, projects);
  const chat = chats.find((found) => found.id === "33333333-cccc-4ccc-8ccc-000000000003")!;
  expect(chat.title).toBe("Before the compaction");
  expect(chat.items.map((item) => ("role" in item ? item.role + ":" + item.text : ""))).toEqual([
    "user:Before the compaction", "assistant:Noted.", "system:Summary of what came before.", "user:Carry on",
  ]);
  expect(chat.model).toBeUndefined();
  expect(chat.skipped).toEqual({ "system record": 1 });
});

test("a single session file can be read by its path, and an abort stops it", async () => {
  const file = join(projects, "-work-demo", "33333333-cccc-4ccc-8ccc-000000000003.jsonl");
  expect((await readAll(claudeCodeReader, file)).chats).toHaveLength(1);
  const controller = new AbortController();
  controller.abort();
  expect((await readAll(claudeCodeReader, projects, controller.signal)).chats).toEqual([]);
});
