import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
  expect(chat).toMatchObject({ source: "claude-code", agent: "claude-code", title: "Fix the retry handler", model: "model-a", cwd: "/work/demo", createdAt: "2026-03-02T09:14:01.000Z", updatedAt: "2026-03-02T09:14:13.000Z" });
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

test("progress, attachment and meta records inside the chain do not cut it short", async () => {
  const turn = (type: string, uuid: string, parentUuid: string | null, message: unknown, extra = {}) => ({ type, uuid, parentUuid, timestamp: "2026-03-02T09:00:00Z", message, ...extra });
  const records = [
    turn("user", "u1", null, { role: "user", content: "First question" }),
    turn("assistant", "side", "u1", { id: "m9", role: "assistant", content: [{ type: "text", text: "abandoned" }] }),
    turn("assistant", "a1", "u1", { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] }),
    { type: "progress", uuid: "p1", parentUuid: "a1", data: { type: "bash_progress" } },
    turn("user", "u2", "p1", { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] }),
    { type: "attachment", uuid: "at1", parentUuid: "u2", attachment: {} },
    turn("assistant", "a2", "at1", { id: "m2", role: "assistant", content: [{ type: "text", text: "One file." }] }),
    turn("user", "meta1", "a2", { role: "user", content: "<caveat>" }, { isMeta: true }),
    turn("user", "u3", "meta1", { role: "user", content: "Second question" }),
    turn("assistant", "a3", "u3", { id: "m3", role: "assistant", content: [{ type: "text", text: "Second answer" }] }),
  ];
  const dir = mkdtempSync(join(tmpdir(), "desk-cc-chain-"));
  writeFileSync(join(dir, "s.jsonl"), records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  const { chats } = await readAll(claudeCodeReader, join(dir, "s.jsonl"));
  const shape = chats[0]!.items.map((item) => (item.kind === "message" ? `${item.role}:${item.text}` : item.kind));
  expect(shape).toEqual(["user:First question", "call", "result", "assistant:One file.", "user:Second question", "assistant:Second answer"]);
  expect(chats[0]!.skipped).toEqual({ "unknown record": 2, "meta record": 1, branch: 1 });
});
