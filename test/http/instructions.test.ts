import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HEADER_LINE } from "../../src/instructions/section.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { EventData } from "../../src/types.ts";
import { startDesk } from "./server.ts";

// An empty home, so the owner's own ~/.claude/skills never reach the prompts of these chats.
const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-instructions-home-")));
const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = fakeHome;
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(fakeHome, { recursive: true, force: true });
});

let desk: ReturnType<typeof startDesk>;
beforeAll(() => {
  desk = startDesk();
});
afterAll(() => desk.stop());

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

// A git repository in the test's workspace, with one AGENTS.md.
function repo(name: string, text: string) {
  const root = join(desk.deps.defaults.workspace, name);
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, "AGENTS.md"), text);
  return { root, file: join(root, "AGENTS.md") };
}

async function json(path: string, body?: unknown) {
  const res = await desk.api(path, body);
  return { status: res.status, body: res.status === 200 ? await res.json() : await res.text() };
}

async function newThread(workspace: string, extra: object = {}): Promise<string> {
  return (await (await desk.api("/api/threads", { workspace, ...extra })).json()).id;
}

const created = (thread: string) => threadEvents(desk.db, thread)[0]!.data as EventData["thread.created"];

test("every instructions route needs a session", async () => {
  const signedOut = startDesk({ signedIn: false });
  const paths = ["/api/instructions", "/api/instructions/file", "/api/threads/t1/instructions"];
  for (const path of paths) expect((await signedOut.api(path)).status).toBe(401);
  for (const path of ["/api/instructions/approve", "/api/threads/t1/instructions/reload"]) expect((await signedOut.api(path, {})).status).toBe(401);
  signedOut.stop();
});

test("a new file is listed, reviewed as plain text, approved by its hash, and then loads (G500)", async () => {
  const { root, file } = repo("g500", "Use tabs.");
  const listed = await json(`/api/instructions?workspace=${encodeURIComponent(root)}`);
  expect(listed.body.files).toEqual([{ path: file, label: "AGENTS.md", hash: sha("Use tabs."), state: "new", bytes: 9 }]);
  const review = await json(`/api/instructions/file?workspace=${encodeURIComponent(root)}&path=${encodeURIComponent(file)}`);
  expect(review.body).toEqual({ label: "AGENTS.md", hash: sha("Use tabs."), state: "new", text: "Use tabs." });
  expect((await json(`/api/instructions/file?workspace=${encodeURIComponent(root)}&path=/etc/hosts`)).status).toBe(404);

  const before = created(await newThread(root));
  expect(before.system).not.toContain("Use tabs.");
  expect(before.instructions![0]!.state).toBe("not approved");

  const stale = await json("/api/instructions/approve", { workspace: root, path: file, hash: sha("Use spaces.") });
  expect(stale).toEqual({ status: 409, body: "AGENTS.md changed since you reviewed it; review it again" });
  expect((await json("/api/instructions/approve", { workspace: root, path: file, hash: sha("Use tabs.") })).status).toBe(200);
  const trust = JSON.parse(readFileSync(join(dirname(desk.deps.settingsFile), "trust.json"), "utf8"));
  expect(trust.folders).toEqual([{ folder: root, files: { "AGENTS.md": sha("Use tabs.") } }]);

  const after = created(await newThread(root));
  expect(after.system).toEndWith(`${HEADER_LINE}\n\nFrom AGENTS.md:\nUse tabs.`);
  expect(after.instructions!.map((ref) => ref.state)).toEqual(["loaded"]);
});

test("a changed file shows in the chat's header, and Reload appends one shown note with the new text (G502)", async () => {
  const { root, file } = repo("g502", "Use tabs.");
  await json("/api/instructions/approve", { workspace: root, path: file, hash: sha("Use tabs.") });
  const thread = await newThread(root);
  const fresh = await json(`/api/threads/${thread}/instructions`);
  expect(fresh.body).toEqual({ workspace: root, off: false, files: [{ path: file, label: "AGENTS.md", state: "loaded", changed: false, review: false }] });

  appendFileSync(file, "\nUse 2 spaces in YAML.");
  const changed = await json(`/api/threads/${thread}/instructions`);
  expect(changed.body.files[0]).toMatchObject({ changed: true, review: true });

  desk.running.add(thread);
  expect((await desk.api(`/api/threads/${thread}/instructions/reload`, {})).status).toBe(409);
  desk.running.delete(thread);

  await json("/api/instructions/approve", { workspace: root, path: file, hash: sha("Use tabs.\nUse 2 spaces in YAML.") });
  expect((await desk.api(`/api/threads/${thread}/instructions/reload`, {})).status).toBe(200);
  const note = threadEvents(desk.db, thread).at(-1)!;
  expect(note.type).toBe("msg.system");
  expect(note.data).toMatchObject({ shown: true, text: `The owner reloaded the project instructions. From here on, they are:\n\n${HEADER_LINE}\n\nFrom AGENTS.md:\nUse tabs.\nUse 2 spaces in YAML.` });
  expect(created(thread).system).not.toContain("YAML");
  expect((await json(`/api/threads/${thread}/instructions`)).body.files[0]).toMatchObject({ changed: false, review: false });
});

test("a chat started without instructions says so in its header", async () => {
  const { root } = repo("off", "Use tabs.");
  const thread = await newThread(root, { instructions: false });
  expect((await json(`/api/threads/${thread}/instructions`)).body).toEqual({ workspace: root, off: true, files: [] });
});

// A fork copies the root's system prompt, so its header names what the root loaded.
test("a branch's header names the files its chat loaded, and shows when one changed", async () => {
  const { root, file } = repo("branch", "Use tabs.");
  await json("/api/instructions/approve", { workspace: root, path: file, hash: sha("Use tabs.") });
  const thread = await newThread(root);
  const asked = appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type: "msg.user", data: { text: "hi", clientId: "u1" } });
  const branch = (await json(`/api/threads/${thread}/branch`, { at: asked.id, how: "edit", clientId: "b1" })).body.thread;
  expect(created(branch).system).toContain("Use tabs.");
  const loaded = { path: file, label: "AGENTS.md", state: "loaded", changed: false, review: false };
  expect((await json(`/api/threads/${branch}/instructions`)).body).toEqual({ workspace: root, off: false, files: [loaded] });
  appendFileSync(file, "\nUse 2 spaces in YAML.");
  expect((await json(`/api/threads/${branch}/instructions`)).body.files).toEqual([{ ...loaded, changed: true, review: true }]);
});

test("instructions: false in settings lists nothing to ask, loads nothing, and the header says off", async () => {
  const { root, file } = repo("switch", "Use tabs.");
  await json("/api/instructions/approve", { workspace: root, path: file, hash: sha("Use tabs.") });
  const before = await newThread(root);
  writeFileSync(desk.deps.settingsFile!, JSON.stringify({ instructions: false }));
  try {
    const listed = await json(`/api/instructions?workspace=${encodeURIComponent(root)}`);
    expect(listed.body).toEqual({ workspace: root, folder: root, off: true, owner: null, files: [], skipped: [] });
    const thread = await newThread(root);
    expect(created(thread).instructions).toEqual([]);
    expect((await json(`/api/threads/${thread}/instructions`)).body).toEqual({ workspace: root, off: true, files: [] });
    expect((await json(`/api/threads/${before}/instructions/reload`, {})).status).toBe(200);
    const none = "The owner reloaded the project instructions. From here on, there are none.";
    expect(threadEvents(desk.db, before).at(-1)!.data).toEqual({ text: none, shown: true, instructions: [] });
  } finally {
    rmSync(desk.deps.settingsFile!);
  }
});

test("a second Reload of the same change appends nothing", async () => {
  const { root, file } = repo("twice", "Use tabs.");
  await json("/api/instructions/approve", { workspace: root, path: file, hash: sha("Use tabs.") });
  const thread = await newThread(root);
  appendFileSync(file, "\nUse 2 spaces in YAML.");
  await json("/api/instructions/approve", { workspace: root, path: file, hash: sha("Use tabs.\nUse 2 spaces in YAML.") });
  const reload = () => desk.api(`/api/threads/${thread}/instructions/reload`, {});
  const statuses = (await Promise.all([reload(), reload()])).map((res) => res.status);
  expect(statuses).toEqual([200, 200]);
  expect(threadEvents(desk.db, thread).filter((event) => event.type === "msg.system")).toHaveLength(1);
});
