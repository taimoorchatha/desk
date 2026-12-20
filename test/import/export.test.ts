// `desk export` (docs/spec/import.md, IMK step 2, decision 10's "desk to
// desk"): desk's own chats and its records as desk-import lines, which a
// second desk imports once. Synthetic chats only, under a fake HOME.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../../src/cli/args.ts";
import { runImportCommand } from "../../src/import/cli.ts";
import { runExport } from "../../src/import/export.ts";
import type { ImportedChat } from "../../src/import/form.ts";
import { deskImportReader } from "../../src/import/readers/desk-import.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, eventsOfTypes } from "../../src/store/events.ts";
import type { AppendInput } from "../../src/types.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "dk-exp-")));
const fakeHome = join(scratch, "h");
const savedHome = process.env.HOME;
const fixture = join(import.meta.dir, "fixtures", "desk-import", "work-harness.jsonl");
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

beforeAll(() => {
  mkdirSync(fakeHome);
  process.env.HOME = fakeHome;
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(scratch, { recursive: true, force: true });
});

let homes = 0;
function deskHome(): string {
  homes++;
  return join(scratch, `d${homes}`);
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (text: string) => out.push(text), err: (text: string) => err.push(text) } };
}

// A desk with one chat that used a tool, an empty chat, and a branch.
function deskWithChats(home: string) {
  mkdirSync(home, { recursive: true });
  const db = openDb(join(home, "desk.db"));
  migrate(db, coreMigrations);
  const clock = createClock(() => Date.parse("2026-12-01T10:00:00Z"));
  const append = (input: AppendInput) => appendEvent(db, "node-a", clock, input);
  const created = { title: "Retry bug", model: "model-a", effort: "medium" as const, system: "", workspace: "/work/billing" };
  append({ thread: "t1", type: "thread.created", data: created });
  const asked = append({ thread: "t1", type: "msg.user", data: { text: "Why do retries double-charge?", clientId: "c1" } });
  const content = [
    { type: "thinking", thinking: "Look at the handler.", signature: "s" },
    { type: "text", text: "Let me read it." },
    { type: "tool_use", id: "call-1", name: "read_file", input: { path: "src/retry.ts" } },
  ];
  const replied = append({ thread: "t1", type: "msg.assistant", data: { executionId: "e1", model: "model-a", content, stopReason: "tool_use", usage } });
  append({ thread: "t1", type: "tool.started", data: { executionId: "e1", callId: "call-1", name: "read_file", input: {}, title: "src/retry.ts", kind: "read" } });
  append({ thread: "t1", type: "tool.ended", data: { executionId: "e1", callId: "call-1", status: "completed", output: "export function retry() {}", ms: 3 } });
  const noted = append({ thread: "t1", type: "msg.system", data: { text: "files were rewound to before step 1", shown: true } });
  append({ thread: "t1", type: "msg.system", data: { text: "a note only the model reads" } });
  append({ thread: "t2", type: "thread.created", data: { ...created, title: "New thread" } });
  const branch = { chat: "t1", from: "t1", after: asked.id, through: asked.id, how: "after" as const };
  append({ thread: "t3", type: "thread.created", data: { ...created, branch } });
  append({ thread: "t3", type: "msg.user", data: { text: "only on the branch", clientId: "c2" } });
  db.close();
  return { asked, replied, noted };
}

function exportedLines(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

async function chatsIn(path: string): Promise<ImportedChat[]> {
  const chats: ImportedChat[] = [];
  for await (const found of deskImportReader.read(path, {})) if (!("problem" in found)) chats.push(found);
  return chats;
}

test("export takes --all, or --chat for each chat, and --out", () => {
  expect(parseArgs(["export", "--all", "--out", "chats.jsonl"])).toEqual({ action: "export", exporting: { chats: [], all: true, out: "chats.jsonl" } });
  expect(parseArgs(["export", "--chat", "t1", "--chat", "t2"])).toEqual({ action: "export", exporting: { chats: ["t1", "t2"] } });
  expect(parseArgs(["export"])).toBe("export needs --all, --memories, or --chat ID for each chat");
  expect(parseArgs(["export", "--all", "--chat", "t1"])).toBe("give --all or --chat, not both");
  expect(parseArgs(["export", "--chat"])).toBe("--chat needs a chat's id");
  expect(parseArgs(["--all"])).toBe("--all goes only with export");
  expect(parseArgs(["doctor", "--out", "x"])).toBe("--out goes only with export");
});

test("a desk chat's main line becomes desk-import lines: messages, thinking, calls, results and shown notes", () => {
  const home = deskHome();
  const { asked, replied, noted } = deskWithChats(home);
  const out = join(scratch, "desk-chats.jsonl");
  const shown = capture();
  expect(runExport({ chats: [], all: true, out }, home, shown.io)).toBe(0);
  expect(shown.out).toEqual([`Exported 1 chat to ${out}`]);
  expect(statSync(out).mode & 0o777).toBe(0o600);

  const [header, ...lines] = exportedLines(out);
  expect(header).toMatchObject({ desk_import: 1, source: "desk" });
  const at = "2026-12-01T10:00:00.000Z";
  expect(lines).toEqual([
    { type: "chat", id: "t1", title: "Retry bug", created_at: at, updated_at: at, model: "model-a", cwd: "/work/billing" },
    { type: "message", chat: "t1", id: asked.id, role: "user", at, text: "Why do retries double-charge?" },
    { type: "message", chat: "t1", id: replied.id, role: "assistant", at, model: "model-a", text: "Let me read it.", thinking: "Look at the handler." },
    { type: "call", chat: "t1", id: "call-1", name: "read_file", input: { path: "src/retry.ts" }, at },
    { type: "result", chat: "t1", call: "call-1", status: "completed", output: "export function retry() {}", at },
    { type: "message", chat: "t1", id: noted.id, role: "system", at, text: "files were rewound to before step 1" },
  ]);
});

test("a second desk imports the export once, and the records round-trip through a second export", async () => {
  const first = deskHome();
  expect(await runImportCommand({ verb: "run", source: "desk-import", path: fixture }, first, true, capture().io)).toBe(0);
  const out = join(scratch, "records.jsonl");
  expect(runExport({ chats: [], all: true, out }, first, capture().io)).toBe(0);

  const chatLine = exportedLines(out)[1]!;
  expect(chatLine).toMatchObject({ type: "chat", source: "work-harness", id: "ws-0412", title: "Billing retries", created_at: "2026-03-02T09:14:00Z" });
  // The items as the fixture gave them, but for attachments, which stay behind.
  const withoutFiles = (chats: ImportedChat[]) => chats.map(({ id, title, items }) => ({ id, title, items: items.map((item) => ({ ...item, files: undefined })) }));
  expect(withoutFiles(await chatsIn(out))).toEqual(withoutFiles(await chatsIn(fixture)));

  const second = deskHome();
  const imported = capture();
  await runImportCommand({ verb: "run", source: "desk-import", path: out }, second, true, imported.io);
  expect(JSON.parse(imported.out[0]!).chats.new).toBe(2);
  const again = capture();
  await runImportCommand({ verb: "run", source: "desk-import", path: out }, second, false, again.io);
  expect(again.out.at(-1)).toBe("Nothing new to import.");
});

test("--all leaves out an undone record; --chat exports it, and refuses a branch or an unknown id", async () => {
  const home = deskHome();
  const done = capture();
  await runImportCommand({ verb: "run", source: "desk-import", path: fixture }, home, true, done.io);
  const { batch } = JSON.parse(done.out[0]!);
  await runImportCommand({ verb: "undo", batch }, home, false, capture().io);

  const all = capture();
  expect(runExport({ chats: [], all: true }, home, all.io)).toBe(0);
  expect(all.out).toHaveLength(1);

  const db = openDb(join(home, "desk.db"));
  const record = eventsOfTypes(db, ["thread.created"])[0]!.thread;
  db.close();
  const one = capture();
  expect(runExport({ chats: [record] }, home, one.io)).toBe(0);
  expect(JSON.parse(one.out[1]!)).toMatchObject({ type: "chat", source: "work-harness", id: "ws-0412" });

  const withBranch = deskHome();
  deskWithChats(withBranch);
  const branch = capture();
  expect(runExport({ chats: ["t3"] }, withBranch, branch.io)).toBe(1);
  expect(branch.err).toEqual(["desk: t3 is a branch, and branches don't travel; export its chat"]);
  const unknown = capture();
  expect(runExport({ chats: ["nope"] }, withBranch, unknown.io)).toBe(1);
  expect(unknown.err).toEqual(["desk: desk has no chat nope"]);
});

test("export never overwrites a file, and says so when desk has no data", () => {
  const home = deskHome();
  deskWithChats(home);
  const out = join(scratch, "taken.jsonl");
  writeFileSync(out, "keep me");
  const taken = capture();
  expect(runExport({ chats: [], all: true, out }, home, taken.io)).toBe(1);
  expect(taken.err).toEqual([`desk: ${out} already exists; give another --out`]);
  expect(readFileSync(out, "utf8")).toBe("keep me");

  const empty = capture();
  const nowhere = deskHome();
  expect(runExport({ chats: [], all: true }, nowhere, empty.io)).toBe(1);
  expect(empty.err).toEqual([`desk: desk has no chats in ${nowhere}`]);
});

// A desk-import file of one chat per id, each a question and its answer.
function sourceFile(name: string, source: string, chats: { id: string; text: string }[]): string {
  const lines: object[] = [{ desk_import: 1, source }];
  for (const { id, text } of chats) {
    lines.push({ type: "chat", id, title: `${source} ${id}` });
    lines.push({ type: "message", chat: id, role: "user", text });
    lines.push({ type: "message", chat: id, role: "assistant", text: `answer to ${text}` });
  }
  const path = join(scratch, name);
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n"));
  return path;
}

function recordKeys(home: string): string[] {
  const db = openDb(join(home, "desk.db"));
  try {
    return eventsOfTypes(db, ["thread.created"]).map((event) => {
      const { imported } = event.data as { imported: { source: string; id: string } };
      return `${imported.source}/${imported.id}`;
    });
  } finally {
    db.close();
  }
}

test("a record keeps its own source in a second desk, which dedupes it with that desk's own import", async () => {
  const first = deskHome();
  await runImportCommand({ verb: "run", source: "desk-import", path: fixture }, first, true, capture().io);
  const out = join(scratch, "own-source.jsonl");
  expect(runExport({ chats: [], all: true, out }, first, capture().io)).toBe(0);

  const second = deskHome();
  await runImportCommand({ verb: "run", source: "desk-import", path: fixture }, second, true, capture().io);
  const shown = capture();
  await runImportCommand({ verb: "run", source: "desk-import", path: out }, second, false, shown.io);
  expect(shown.out[0]).toStartWith("0 new · 2 already here");
  expect(recordKeys(second)).toEqual(["work-harness/ws-0412", "work-harness/ws-0413"]);
});

test("records of two sources that share an id both reach a second desk", async () => {
  const first = deskHome();
  await runImportCommand({ verb: "run", source: "desk-import", path: sourceFile("one.jsonl", "harness-one", [{ id: "1", text: "alpha" }]) }, first, true, capture().io);
  await runImportCommand({ verb: "run", source: "desk-import", path: sourceFile("two.jsonl", "harness-two", [{ id: "1", text: "beta" }]) }, first, true, capture().io);
  const out = join(scratch, "two-sources.jsonl");
  expect(runExport({ chats: [], all: true, out }, first, capture().io)).toBe(0);

  const second = deskHome();
  const shown = capture();
  await runImportCommand({ verb: "run", source: "desk-import", path: out }, second, false, shown.io);
  expect(shown.out.join("\n")).not.toContain("appears twice");
  expect(recordKeys(second)).toEqual(["harness-one/1", "harness-two/1"]);
});

test("a changed chat's newer record keeps the key in a second desk, and the older one comes too", async () => {
  const first = deskHome();
  await runImportCommand({ verb: "run", source: "desk-import", path: sourceFile("v1.jsonl", "h", [{ id: "c0", text: "first version" }]) }, first, true, capture().io);
  await runImportCommand({ verb: "run", source: "desk-import", path: sourceFile("v2.jsonl", "h", [{ id: "c0", text: "rewritten version" }]) }, first, true, capture().io);
  const out = join(scratch, "changed.jsonl");
  expect(runExport({ chats: [], all: true, out }, first, capture().io)).toBe(0);

  const second = deskHome();
  const shown = capture();
  await runImportCommand({ verb: "run", source: "desk-import", path: out }, second, false, shown.io);
  expect(shown.out.join("\n")).not.toContain("appears twice");
  const db = openDb(join(second, "desk.db"));
  const texts = eventsOfTypes(db, ["import.message"]).map((event) => (event.data as { text: string }).text);
  db.close();
  expect(texts).toContain("first version");
  expect(texts).toContain("rewritten version");

  // The source's own current version is already here.
  const again = capture();
  await runImportCommand({ verb: "run", source: "desk-import", path: sourceFile("v2-again.jsonl", "h", [{ id: "c0", text: "rewritten version" }]) }, second, false, again.io);
  expect(again.out[0]).toStartWith("0 new · 1 already here");
});
