// The agent an imported chat ran on (#142): desk-import's optional `agent`,
// kept as text in the record's thread.created, read by readRecordAgent before
// Continue acts on it, and written again by `desk export`. Made-up agent
// names only, under a fake HOME.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRecordAgent } from "../../src/import/agent.ts";
import { runImportCommand } from "../../src/import/cli.ts";
import { runExport } from "../../src/import/export.ts";
import type { ImportedChat, ReadProblem } from "../../src/import/form.ts";
import { deskImportReader } from "../../src/import/readers/desk-import.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, eventsOfTypes } from "../../src/store/events.ts";
import type { EventData } from "../../src/types.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "dk-agent-")));
const savedHome = process.env.HOME;
beforeAll(() => {
  mkdirSync(join(scratch, "h"));
  process.env.HOME = join(scratch, "h");
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(scratch, { recursive: true, force: true });
});

const io = { out: () => {}, err: () => {} };

function writeFile(name: string, lines: object[]): string {
  const path = join(scratch, name);
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n"));
  return path;
}

function chatFile(name: string, agent: unknown): string {
  return writeFile(name, [
    { desk_import: 1, source: "work-harness" },
    { type: "chat", id: "w1", title: "Billing retries", agent },
    { type: "message", chat: "w1", role: "user", text: "Why do retries double-charge?" },
  ]);
}

async function readAll(path: string) {
  const chats: ImportedChat[] = [];
  const problems: ReadProblem[] = [];
  for await (const found of deskImportReader.read(path, {})) {
    if ("problem" in found) problems.push(found);
    else chats.push(found);
  }
  return { chats, problems };
}

test("readRecordAgent takes an agent desk knows, with or without a named agent, and nothing else", () => {
  expect(readRecordAgent("kiro")).toEqual({ agent: "kiro", name: "Kiro" });
  expect(readRecordAgent("kiro:demo-reviewer")).toEqual({ agent: "kiro", name: "Kiro", named: "demo-reviewer" });
  expect(readRecordAgent("codex")).toEqual({ agent: "codex", name: "Codex" });
  expect(readRecordAgent("claude-code")).toEqual({ agent: "claude-code", name: "Claude Agent" });
  // Kiro puts no rule on its agents' names, so one with a space is a name.
  expect(readRecordAgent("kiro:Code Reviewer")).toEqual({ agent: "kiro", name: "Kiro", named: "Code Reviewer" });
  expect(readRecordAgent(`kiro:${"a".repeat(100)}`)?.named).toHaveLength(100);
  // Kiro's built-in default agent is no named agent, in records imported before the reader dropped it.
  expect(readRecordAgent("kiro:default")).toEqual({ agent: "kiro", name: "Kiro" });
  const malformed = ["kiro:", "kiro:   ", "kiro:.", "kiro:..", "kiro:../../etc", "kiro:a/b", "kiro:a\\b", "kiro:a\nb", "kiro:a\u0000b", `kiro:${"a".repeat(101)}`, "kiro:-x", "kiro:--help"];
  for (const text of [undefined, "", "acme", "acme:helper", "Kiro", "toString", ...malformed]) {
    expect(readRecordAgent(text)).toBeUndefined();
  }
});

test("a chat line's agent is kept as the file wrote it; an unknown one too, and a long one is cut", async () => {
  expect((await readAll(chatFile("named.jsonl", "kiro:billing-helper"))).chats[0]!.agent).toBe("kiro:billing-helper");
  const unknown = await readAll(chatFile("unknown.jsonl", "acme:helper"));
  expect(unknown.problems).toEqual([]);
  expect(unknown.chats[0]!.agent).toBe("acme:helper");
  const long = await readAll(chatFile("long.jsonl", `kiro:${"a".repeat(300)}`));
  expect(long.chats[0]!.agent).toHaveLength(200);
  expect(long.problems.map((each) => each.problem)).toEqual(["agent is cut to 200 characters"]);
  expect((await readAll(chatFile("none.jsonl", undefined))).chats[0]!.agent).toBeUndefined();
});

test("an agent that isn't text is left out with a problem, and the chat is kept", async () => {
  const { chats, problems } = await readAll(chatFile("number.jsonl", 42));
  expect(chats.map((chat) => chat.id)).toEqual(["w1"]);
  expect(chats[0]!.agent).toBeUndefined();
  expect(problems).toEqual([{ problem: "agent is not text, so it is left out", file: join(scratch, "number.jsonl"), line: 2 }]);
});

function importedOf(home: string): NonNullable<EventData["thread.created"]["imported"]>[] {
  const db = openDb(join(home, "desk.db"));
  try {
    return eventsOfTypes(db, ["thread.created"]).map((event) => (event.data as EventData["thread.created"]).imported!);
  } finally {
    db.close();
  }
}

test("the record keeps the agent in its thread.created, and desk export writes it again", async () => {
  const home = join(scratch, "d1");
  expect(await runImportCommand({ verb: "run", source: "desk-import", path: chatFile("record.jsonl", "kiro:billing-helper") }, home, true, io)).toBe(0);
  expect(importedOf(home)[0]).toMatchObject({ source: "work-harness", id: "w1", agent: "kiro:billing-helper" });

  const out = join(scratch, "records-out.jsonl");
  expect(runExport({ chats: [], all: true, out }, home, io)).toBe(0);
  const chatLine = JSON.parse(readFileSync(out, "utf8").split("\n")[1]!);
  expect(chatLine).toMatchObject({ type: "chat", source: "work-harness", id: "w1", agent: "kiro:billing-helper" });
});

test("desk export names the agent a desk chat ran on, with its named agent, and none for a chat on a model", () => {
  const home = join(scratch, "d2");
  mkdirSync(home);
  const db = openDb(join(home, "desk.db"));
  migrate(db, coreMigrations);
  const clock = createClock(() => Date.parse("2026-12-01T10:00:00Z"));
  const created = { title: "On Kiro", model: "kiro", effort: "medium" as const, system: "", workspace: "/work/billing", provider: "kiro" };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data: created });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "Hello", clientId: "c1" } });
  appendEvent(db, "node-a", clock, { thread: "t2", type: "thread.created", data: { ...created, title: "On a model", model: "model-a", provider: undefined } });
  appendEvent(db, "node-a", clock, { thread: "t2", type: "msg.user", data: { text: "Hello", clientId: "c2" } });
  appendEvent(db, "node-a", clock, { thread: "t3", type: "thread.created", data: { ...created, title: "On a named agent", namedAgent: "Demo Reviewer" } });
  appendEvent(db, "node-a", clock, { thread: "t3", type: "msg.user", data: { text: "Hello", clientId: "c3" } });
  db.close();

  const out = join(scratch, "desk-out.jsonl");
  expect(runExport({ chats: [], all: true, out }, home, io)).toBe(0);
  const chatLines = readFileSync(out, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((line) => line.type === "chat");
  expect(chatLines.map((line) => [line.id, line.agent])).toEqual([["t1", "kiro"], ["t2", undefined], ["t3", "kiro:Demo Reviewer"]]);
});
