// The instructions routes Settings → Memory uses (docs/spec/memory.md,
// "Routes"): the owner's own AGENTS.md, read and saved with its previous
// version kept, and the approved folders with "Stop using".
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { EventData } from "../../src/types.ts";
import { threadEvents } from "../../src/store/events.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
beforeAll(() => {
  desk = startDesk();
});
afterAll(() => desk.stop());

const dataDir = () => dirname(desk.deps.settingsFile);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

async function json(path: string, body?: unknown, method?: string) {
  const res = method
    ? await fetch(`http://${desk.host}${path}`, { method, headers: { ...desk.headers, "content-type": "application/json" }, body: JSON.stringify(body) })
    : await desk.api(path, body);
  return { status: res.status, body: res.status === 200 ? await res.json() : await res.text() };
}

function repo(name: string, text: string) {
  const root = join(desk.deps.defaults.workspace, name);
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, "AGENTS.md"), text);
  return root;
}

test("the new routes need a session", async () => {
  const signedOut = startDesk({ signedIn: false });
  try {
    expect((await signedOut.api("/api/instructions/home")).status).toBe(401);
    expect((await signedOut.api("/api/instructions/approved")).status).toBe(401);
    expect((await signedOut.api("/api/instructions/forget", { folder: "/tmp" })).status).toBe(401);
    const put = await fetch(`http://${signedOut.host}/api/instructions/home`, { method: "PUT", headers: { ...signedOut.headers, "content-type": "application/json" }, body: JSON.stringify({ text: "x" }) });
    expect(put.status).toBe(401);
    expect(existsSync(join(dirname(signedOut.deps.settingsFile), "AGENTS.md"))).toBe(false);
  } finally {
    signedOut.stop();
  }
});

test("your instructions are read, saved with the old text kept, and start new chats (G505)", async () => {
  expect((await json("/api/instructions/home")).body).toEqual({ text: "", bytes: 0 });
  expect((await json("/api/instructions/home", { text: "Answer in British English." }, "PUT")).body).toEqual({ text: "Answer in British English.", bytes: 26 });
  expect(readFileSync(join(dataDir(), "AGENTS.md"), "utf8")).toBe("Answer in British English.");
  await json("/api/instructions/home", { text: "Answer in Scots." }, "PUT");
  expect((await json("/api/instructions/home")).body.text).toBe("Answer in Scots.");
  const kept = readdirSync(join(dataDir(), "history", "instructions"));
  expect(kept.map((name) => readFileSync(join(dataDir(), "history", "instructions", name), "utf8"))).toEqual(["Answer in British English."]);

  const id = (await (await desk.api("/api/threads", { workspace: desk.deps.defaults.workspace })).json()).id;
  const created = threadEvents(desk.db, id)[0]!.data as EventData["thread.created"];
  expect(created.system).toContain("Answer in Scots.");
});

// A chat loads at most 16 KB of any one file, so a longer text would reach it cut.
test("your instructions over 16 KB are refused and the file is left as it was", async () => {
  await json("/api/instructions/home", { text: "Keep it short." }, "PUT");
  const refused = await json("/api/instructions/home", { text: "x".repeat(16 * 1024 + 1) }, "PUT");
  expect(refused.status).toBe(400);
  expect(refused.body).toContain("at most 16 KB");
  expect(readFileSync(join(dataDir(), "AGENTS.md"), "utf8")).toBe("Keep it short.");
});

test("your instructions of 16 KB reach a new chat whole, never cut", async () => {
  const text = `${"y".repeat(16 * 1024 - 4)}TAIL`;
  expect((await json("/api/instructions/home", { text }, "PUT")).status).toBe(200);
  const id = (await (await desk.api("/api/threads", { workspace: desk.deps.defaults.workspace })).json()).id;
  const created = threadEvents(desk.db, id)[0]!.data as EventData["thread.created"];
  expect(created.system).toContain(text);
  expect(created.system).not.toContain("[cut at");
  await json("/api/instructions/home", { text: "" }, "PUT");
});

test("approved folders are listed by their files, and Stop using forgets them", async () => {
  const root = repo("approved-list", "Use tabs.");
  await json("/api/instructions/approve", { workspace: root, path: join(root, "AGENTS.md"), hash: sha("Use tabs.") });
  const listed = await json("/api/instructions/approved");
  expect(listed.body.problem).toBeNull();
  expect(listed.body.folders).toContainEqual({ folder: root, files: ["AGENTS.md"] });

  expect((await json("/api/instructions/forget", { folder: root })).status).toBe(200);
  expect((await json("/api/instructions/approved")).body.folders.some((entry: { folder: string }) => entry.folder === root)).toBe(false);
  const asked = await json(`/api/instructions?workspace=${encodeURIComponent(root)}`);
  expect(asked.body.files[0].state).toBe("new");
  expect((await json("/api/instructions/forget", { folder: root })).status).toBe(404);
});

// A chat can swap a folder in its workspace for a link; forgetting through
// it would clear another folder's approvals and leave this one listed.
test("Stop using refuses a folder that is now a link, and forgets nothing", async () => {
  const a = repo("link-a", "Use tabs.");
  const b = repo("link-b", "Use spaces.");
  await json("/api/instructions/approve", { workspace: a, path: join(a, "AGENTS.md"), hash: sha("Use tabs.") });
  await json("/api/instructions/approve", { workspace: b, path: join(b, "AGENTS.md"), hash: sha("Use spaces.") });
  rmSync(a, { recursive: true });
  symlinkSync(b, a);

  const refused = await json("/api/instructions/forget", { folder: a });
  expect(refused.status).toBe(409);
  expect(refused.body).toBe(`${a} is now a link to ${b}; desk won't follow it.`);
  const listed = (await json("/api/instructions/approved")).body.folders;
  expect(listed).toContainEqual({ folder: a, files: ["AGENTS.md"] });
  expect(listed).toContainEqual({ folder: b, files: ["AGENTS.md"] });
});

test("Stop using still forgets a folder that has gone away", async () => {
  const gone = repo("gone-away", "Use tabs.");
  await json("/api/instructions/approve", { workspace: gone, path: join(gone, "AGENTS.md"), hash: sha("Use tabs.") });
  rmSync(gone, { recursive: true });
  expect((await json("/api/instructions/forget", { folder: gone })).status).toBe(200);
  expect((await json("/api/instructions/approved")).body.folders.some((entry: { folder: string }) => entry.folder === gone)).toBe(false);
});

test("a broken trust.json lists no folder and says why", async () => {
  const file = join(dataDir(), "trust.json");
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  writeFileSync(file, "{ not json");
  try {
    const listed = await json("/api/instructions/approved");
    expect(listed.body.folders).toEqual([]);
    expect(listed.body.problem).toContain("is not valid JSON");
  } finally {
    writeFileSync(file, before ?? '{"folders":[]}');
  }
});
