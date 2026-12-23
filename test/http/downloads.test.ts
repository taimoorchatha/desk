// The download route (#116): a chat as Markdown, a reply's code block and a
// file in the chat's folder, each an inert attachment, with the folder's and
// the hidden paths' refusals.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { createDownloadRoutes } from "../../src/http/downloads.ts";
import { appendEvent } from "../../src/store/events.ts";
import type { StoredEvent } from "../../src/types.ts";
import { startDesk } from "./server.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-downloads-")));
const permissionsFile = join(base, "permissions.json");
afterAll(() => rmSync(base, { recursive: true, force: true }));

let desk: ReturnType<typeof startDesk>;
let thread: string;
let workspace: string;

beforeEach(async () => {
  desk = startDesk({ extraRoutes: (guard, deps) => createDownloadRoutes({ db: deps.db, guard, permissionsFile }) });
  const res = await desk.api("/api/threads", {});
  thread = ((await res.json()) as { id: string }).id;
  workspace = desk.deps.defaults.workspace;
});

afterEach(() => desk.stop());

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

function append(type: string, data: unknown, parent?: string, on = thread): StoredEvent {
  return appendEvent(desk.db, "node-test", desk.deps.clock, { thread: on, type, data, parent });
}

// A reply, with a tool_use block for each call id it asks for.
function reply(text: string, parent?: string, calls: string[] = [], executionId = "x1"): StoredEvent {
  const uses = calls.map((id) => ({ type: "tool_use", id, name: "write_file", input: {} }));
  const content = [{ type: "text", text, citations: null }, ...uses];
  return append("msg.assistant", { executionId, model: "fake", content, stopReason: "end_turn", usage }, parent);
}

function expectInert(res: Response) {
  expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Content-Disposition")).toStartWith("attachment; filename*=UTF-8''");
}

const file = (path: string) => desk.api(`/api/threads/${thread}/download/file?path=${encodeURIComponent(path)}`);

test("a file in the chat's folder downloads with its name and its exact bytes", async () => {
  mkdirSync(join(workspace, "src"));
  const bytes = new Uint8Array([0x3c, 0x68, 0x31, 0x3e, 0x00, 0xff, 0x0a]);
  writeFileSync(join(workspace, "src", "page one.html"), bytes);
  const res = await file("src/page one.html");
  expect(res.status).toBe(200);
  expectInert(res);
  expect(res.headers.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''page%20one.html");
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
});

test("a path outside the chat's folder is refused, by .. , by an absolute path and through a link", async () => {
  const outside = join(base, "outside.txt");
  writeFileSync(outside, "secret");
  symlinkSync(outside, join(workspace, "link.txt"));
  for (const path of ["../outside.txt", outside, "link.txt"]) {
    const res = await file(path);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("outside the workspace");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  }
});

test("a .env file stays hidden unless the owner's switch is on, and a hidden folder is refused", async () => {
  writeFileSync(join(workspace, ".env"), "KEY=1");
  const refused = await file(".env");
  expect(refused.status).toBe(403);
  expect(await refused.text()).toContain(".env file");
  writeFileSync(permissionsFile, JSON.stringify({ rules: [], readEnvFiles: { [workspace]: true } }));
  try {
    expect(await (await file(".env")).text()).toBe("KEY=1");
  } finally {
    rmSync(permissionsFile);
  }

  const vault = join(workspace, "vault");
  mkdirSync(vault);
  writeFileSync(join(vault, "credentials.json"), "{}");
  const savedHide = config.hide;
  config.hide = [vault];
  try {
    const hidden = await file("vault/credentials.json");
    expect(hidden.status).toBe(403);
    expect(await hidden.text()).toContain("hidden");
  } finally {
    config.hide = savedHide;
  }
});

test("a folder, a missing file and a chat with no such id are refused", async () => {
  mkdirSync(join(workspace, "dir"));
  expect((await file("dir")).status).toBe(409);
  expect((await file("gone.txt")).status).toBe(404);
  expect((await desk.api("/api/threads/nope/download/file?path=a")).status).toBe(404);
  expect((await desk.api(`/api/threads/${thread}/download/file`)).status).toBe(400);
});

// A read error that escaped the handler skipped withSecurityHeaders and came
// back as Bun's own error page.
function expectRefusal(res: Response, status: number) {
  expect(res.status).toBe(status);
  expect(res.headers.get("Content-Type")).toStartWith("text/plain");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Content-Disposition")).toBeNull();
}

test("a path through a file and a NUL in a path are refused with desk's headers", async () => {
  writeFileSync(join(workspace, "README.md"), "# hi");
  const through = await file("README.md/x");
  expectRefusal(through, 404);
  expect(await through.text()).toBe("README.md/x doesn't exist in this chat's folder any more.");
  const nul = await file("a\u0000b");
  expectRefusal(nul, 400);
  expect(await nul.text()).toContain("NUL");
});

// root reads any file, so there the file isn't locked.
test.skipIf(process.getuid?.() === 0)("a file desk may not read is refused with desk's headers", async () => {
  const locked = join(workspace, "locked.txt");
  writeFileSync(locked, "x");
  chmodSync(locked, 0o000);
  try {
    const res = await file("locked.txt");
    expectRefusal(res, 403);
    expect(await res.text()).toBe("desk isn't allowed to read locked.txt.");
  } finally {
    chmodSync(locked, 0o644);
  }
});

test("a reply's code block downloads by its number, nested ones counted, named by its fence", async () => {
  const text = "Two:\n\n```ts src/app.ts\nconst a = 1;\n```\n\n- in a list:\n\n  ```python\n  print('<b>')\n  ```\n";
  const event = reply(text);
  const code = (block: number) => desk.api(`/api/threads/${thread}/download/code?event=${event.id}&block=${block}`);
  const first = await code(0);
  expectInert(first);
  expect(first.headers.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''app.ts");
  expect(await first.text()).toBe("const a = 1;");
  const second = await code(1);
  expect(second.headers.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''code.py");
  expect(await second.text()).toBe("print('<b>')");
  expect((await code(2)).status).toBe(404);
  const user = append("msg.user", { text: "```\nx\n```", clientId: "c1" });
  expect((await desk.api(`/api/threads/${thread}/download/code?event=${user.id}&block=0`)).status).toBe(404);
});

test("the whole chat downloads as Markdown: each message's source, and a line per tool step after the reply that ran it", async () => {
  const ask = append("msg.user", { text: "Make a **table**", clientId: "c1" });
  append("execution.started", { executionId: "x1", trigger: ask.id });
  const first = reply("Writing it.", ask.id, ["a"]);
  append("tool.started", { executionId: "x1", callId: "a", name: "write_file", input: {}, title: "write notes.md", kind: "edit" });
  const result = append("tool.ended", { executionId: "x1", callId: "a", status: "completed", output: "ok", ms: 1 }, first.id);
  reply("| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two", result.id);
  append("execution.ended", { executionId: "x1", outcome: "done" });
  const res = await desk.api(`/api/threads/${thread}/download`);
  expectInert(res);
  expect(res.headers.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''New%20thread.md");
  expect(await res.text()).toBe("# New thread\n\n## You\n\nMake a **table**\n\n## Assistant\n\nWriting it.\n\n> Tool: write notes.md\n\n## Assistant\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two\n");
});

// Both are stored while a reply streams, so before it in the log.
test("a queued message and a steer sit where the model saw them, and one still queued comes last", async () => {
  const a = append("msg.user", { text: "A", clientId: "c1" });
  append("execution.started", { executionId: "x1", trigger: a.id });
  append("msg.user", { text: "Q", clientId: "c2", delivery: "queue" });
  reply("R1", a.id);
  append("execution.ended", { executionId: "x1", outcome: "done" });
  const b = append("msg.user", { text: "B", clientId: "c3" });
  append("execution.started", { executionId: "x2", trigger: b.id });
  append("msg.user", { text: "S", clientId: "c4" });
  reply("R2", b.id, [], "x2");
  append("execution.ended", { executionId: "x2", outcome: "done" });
  const c = append("msg.user", { text: "C", clientId: "c5" });
  append("execution.started", { executionId: "x3", trigger: c.id });
  append("msg.user", { text: "W", clientId: "c6", delivery: "queue" });
  append("msg.user", { text: "T", clientId: "c7" });
  const markdown = await (await desk.api(`/api/threads/${thread}/download`)).text();
  const said = markdown.split("\n\n").filter((part) => !part.startsWith("#"));
  expect(said).toEqual(["A", "R1", "Q", "B", "R2", "S", "C", "T", "W\n"]);
});

test("a chat started under another starts with its task, and desk's notes from other chats stay as notes", async () => {
  const parentRes = await desk.api("/api/threads", { title: "Audit plan" });
  const parent = ((await parentRes.json()) as { id: string }).id;
  const task = append("msg.user", { text: "Audit src/http", clientId: "c1", from: { parent: { thread: parent, call: "c1" } } });
  append("execution.started", { executionId: "x1", trigger: task.id });
  reply("Done: every route is guarded.", task.id);
  append("execution.ended", { executionId: "x1", outcome: "done" });
  append("msg.user", { text: "A chat under this one finished.", clientId: "c2", from: { child: "t-child" } });
  append("msg.user", { text: "A message from chat Other waits.", clientId: "c3", from: { peer: "m1" } });
  append("msg.user", { text: "Thanks", clientId: "c4" });
  const markdown = await (await desk.api(`/api/threads/${thread}/download`)).text();
  const title = desk.db.query<{ title: string }, [string]>("SELECT title FROM threads WHERE id = ?").get(parent)!.title;
  expect(markdown).toBe(`# New thread\n\n## Task from ${title}\n\nAudit src/http\n\n## Assistant\n\nDone: every route is guarded.\n\n## Note\n\nA chat under this one finished.\n\n## Note\n\nA message from chat Other waits.\n\n## You\n\nThanks\n`);
});

test("an imported chat's messages keep the order they were read in", async () => {
  append("import.message", { i: 0, role: "user", text: "Hi" });
  append("import.message", { i: 1, role: "call", text: "{}", name: "grep", call: "g" });
  append("import.message", { i: 2, role: "result", text: "found", call: "g" });
  append("import.message", { i: 3, role: "assistant", text: "Found it" });
  const markdown = await (await desk.api(`/api/threads/${thread}/download`)).text();
  expect(markdown).toBe("# New thread\n\n## You\n\nHi\n\n> Tool: grep\n\n## Assistant\n\nFound it\n");
});

test("every download needs the owner's session", async () => {
  const signedOut = startDesk({ signedIn: false, extraRoutes: (guard, deps) => createDownloadRoutes({ db: deps.db, guard, permissionsFile }) });
  try {
    const paths = [`/api/threads/${thread}/download`, `/api/threads/${thread}/download/code?event=e&block=0`, `/api/threads/${thread}/download/file?path=a`];
    for (const path of paths) {
      const res = await signedOut.api(path);
      expect(res.status).toBe(401);
      expect(res.headers.get("Content-Disposition")).toBeNull();
    }
  } finally {
    signedOut.stop();
  }
});
