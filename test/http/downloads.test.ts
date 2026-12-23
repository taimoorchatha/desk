// The download route (#116): a chat as Markdown, a reply's code block and a
// file in the chat's folder, each an inert attachment, with the folder's and
// the hidden paths' refusals.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

function append(type: string, data: unknown): StoredEvent {
  return appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type, data });
}

function reply(text: string): StoredEvent {
  return append("msg.assistant", { executionId: "x1", model: "fake", content: [{ type: "text", text, citations: null }], stopReason: "end_turn", usage });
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

test("the whole chat downloads as Markdown: each message's source, and a line per tool step", async () => {
  append("msg.user", { text: "Make a **table**", clientId: "c1" });
  append("tool.started", { executionId: "x1", callId: "a", name: "write_file", input: {}, title: "write notes.md", kind: "edit" });
  reply("| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two");
  const res = await desk.api(`/api/threads/${thread}/download`);
  expectInert(res);
  expect(res.headers.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''New%20thread.md");
  expect(await res.text()).toBe("# New thread\n\n## You\n\nMake a **table**\n\n> Tool: write notes.md\n\n## Assistant\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two\n");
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
