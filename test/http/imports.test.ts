import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { JobProgress } from "../../src/import/job.ts";
import { claudeCodeReader } from "../../src/import/readers/claude-code.ts";
import type { ServerFrame } from "../../src/types.ts";
import { startDesk } from "./server.ts";

// A fake HOME, so no test reads the owner's own ~/.claude, ~/.codex or others.
const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-imports-home-")));
const SOURCE_VARIABLES = ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "KIRO_HOME", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"];
const saved = Object.fromEntries(SOURCE_VARIABLES.map((name) => [name, process.env[name]]));

beforeAll(() => {
  for (const name of SOURCE_VARIABLES) delete process.env[name];
  process.env.HOME = fakeHome;
  cpSync(join(import.meta.dir, "../import/fixtures/claude-code/projects"), join(fakeHome, ".claude", "projects"), { recursive: true });
});

afterAll(() => {
  for (const name of SOURCE_VARIABLES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(fakeHome, { recursive: true, force: true });
});

let desk: ReturnType<typeof startDesk>;
let frames: ServerFrame[];

beforeEach(() => {
  desk = startDesk();
  frames = [];
  desk.bus.subscribe((frame) => frames.push(frame));
});

afterEach(() => desk.stop());

const KEY = "sk-ant-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5";
const PNG = Buffer.from("89504e470d0a1a0a" + "00".repeat(92), "hex").toString("base64");

// A desk-import file of `count` chats under the fake home, each a question
// (with an image on the first) and an answer.
function importFile(name: string, count: number): string {
  const lines: object[] = [{ desk_import: 1, source: "work-harness" }];
  for (let n = 0; n < count; n++) {
    lines.push({ type: "chat", id: `c${n}`, title: `Chat ${n}`, created_at: `2026-03-0${(n % 9) + 1}T09:00:00Z` });
    lines.push({ type: "message", chat: `c${n}`, id: `q${n}`, role: "user", text: `question ${n} about walrus ${n === 0 ? KEY : ""}` });
    if (n === 0) lines.push({ type: "attachment", chat: "c0", message: "q0", name: "shot.png", mime: "image/png", base64: PNG });
    lines.push({ type: "message", chat: `c${n}`, id: `a${n}`, role: "assistant", text: `answer ${n}` });
  }
  const path = join(fakeHome, name);
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n"));
  return path;
}

type JobView = { id: string; source: string; write: boolean; progress: JobProgress };

async function startJob(route: "check" | "start", body: object): Promise<string> {
  const res = await desk.api(`/api/imports/${route}`, body);
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

async function finished(id: string): Promise<JobView> {
  for (let tries = 0; tries < 1000; tries++) {
    const view = (await (await desk.api(`/api/imports/jobs/${id}`)).json()) as JobView;
    if (!["checking", "writing"].includes(view.progress.status)) return view;
    await Bun.sleep(10);
  }
  throw new Error("the job never finished");
}

const importedThreads = () => desk.db.query<{ id: string }, []>("SELECT id FROM threads WHERE kind = 'imported'").all();

test("sources lists every reader, with what desk finds under HOME", async () => {
  const res = await desk.api("/api/imports/sources");
  expect(res.status).toBe(200);
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  const rows = (await res.json()) as { id: string; path?: string; chats?: number }[];
  expect(rows.map((row) => row.id)).toEqual(["claude-code", "codex", "pi", "oh-my-pi", "kiro", "chatgpt", "desk-import"]);
  const claude = rows.find((row) => row.id === "claude-code")!;
  expect(claude).toMatchObject({ path: join(fakeHome, ".claude", "projects"), chats: claudeCodeReader.find(fakeHome, {})!.count });
  expect(claude.chats).toBeGreaterThan(0);
  expect(rows.find((row) => row.id === "codex")!.path).toBeUndefined();
});

test("every import route needs a session", async () => {
  desk.stop();
  desk = startDesk({ signedIn: false });
  expect((await desk.api("/api/imports/sources")).status).toBe(401);
  expect((await desk.api("/api/imports/check", { source: "desk-import", path: importFile("x.jsonl", 1) })).status).toBe(401);
  expect((await desk.api("/api/imports/jobs/anything")).status).toBe(401);
});

test("a check counts what would come in and writes nothing", async () => {
  const id = await startJob("check", { source: "desk-import", path: importFile("two.jsonl", 2) });
  const view = await finished(id);
  expect(view).toMatchObject({ source: "desk-import", write: false });
  expect(view.progress.status).toBe("done");
  expect(view.progress.chats.new).toBe(2);
  expect(view.progress.messages).toBe(4);
  expect(view.progress.secrets.count).toBe(1);
  expect(view.progress.secrets.first[0]!.mask).not.toContain(KEY);
  expect(desk.db.query("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });
});

test("an import writes records, never publishes their messages, and search finds them", async () => {
  const id = await startJob("start", { source: "desk-import", path: importFile("three.jsonl", 3) });
  const view = await finished(id);
  expect(view.progress.status).toBe("done");
  expect(view.progress.written).toBe(6);
  expect(importedThreads()).toHaveLength(3);
  const published = frames.flatMap((frame) => (frame.type === "event" ? [frame.event.type] : []));
  expect(published).toContain("thread.created");
  expect(published).toContain("import.complete");
  expect(published).not.toContain("import.message");
  // Search's catch-up ran while the job wrote: the messages were never published.
  const hits = (await (await desk.api("/api/search?q=walrus")).json()) as unknown[];
  expect(hits).toHaveLength(3);
  // The key was replaced before it was written.
  const raw = desk.db.query<{ raw: string }, []>("SELECT raw FROM events").all();
  expect(raw.some((row) => row.raw.includes(KEY))).toBe(false);
});

test("an image is copied into desk's data folder, within settings.json's file limits", async () => {
  const home = dirname(desk.deps.settingsFile);
  writeFileSync(desk.deps.settingsFile, JSON.stringify({ import: { fileLimits: { file: 10 } } }));
  const tooLarge = await finished(await startJob("check", { source: "desk-import", path: importFile("limits.jsonl", 1) }));
  expect(tooLarge.progress.files).toMatchObject({ kept: 0, tooLarge: 1 });

  writeFileSync(desk.deps.settingsFile, "{}");
  const kept = await finished(await startJob("start", { source: "desk-import", path: importFile("kept.jsonl", 1) }));
  expect(kept.progress.files).toMatchObject({ kept: 1, tooLarge: 0 });
  expect(Bun.file(join(home, "imports", "files", new Bun.CryptoHasher("sha256").update(Buffer.from(PNG, "base64")).digest("hex"))).size).toBe(100);
});

test("one import at a time; a check may run beside it", async () => {
  const path = importFile("many.jsonl", 200);
  const first = await startJob("start", { source: "desk-import", path });
  const second = await desk.api("/api/imports/start", { source: "desk-import", path });
  expect(second.status).toBe(409);
  expect((await desk.api("/api/imports/check", { source: "desk-import", path })).status).toBe(200);
  await finished(first);
  expect((await desk.api("/api/imports/start", { source: "desk-import", path })).status).toBe(200);
});

test("cancel stops a job and answers with where it got to", async () => {
  const id = await startJob("start", { source: "desk-import", path: importFile("cancel.jsonl", 500) });
  const res = await desk.api(`/api/imports/jobs/${id}/cancel`, {});
  expect(res.status).toBe(200);
  const view = (await res.json()) as JobView;
  expect(view.progress.status).toBe("cancelled");
  expect((await desk.api("/api/imports/jobs/nope/cancel", {})).status).toBe(404);
  expect((await desk.api("/api/imports/jobs/nope")).status).toBe(404);
});

test("a path is checked before any job starts", async () => {
  const home = dirname(desk.deps.settingsFile);
  mkdirSync(join(home, "inside"), { recursive: true });
  writeFileSync(join(home, "inside", "chats.jsonl"), "");
  const refusals: [object, string][] = [
    [{ source: "nobody" }, "no reader named nobody"],
    [{ source: "desk-import", path: "relative/chats.jsonl" }, "full path"],
    [{ source: "desk-import", path: join(fakeHome, "missing.jsonl") }, "can't find"],
    [{ source: "desk-import", path: join(home, "inside", "chats.jsonl") }, "desk's own data folder"],
    [{ source: "desk-import", path: home }, "desk's own data folder"],
    [{ source: "chatgpt" }, "give their path"],
    [{ source: "desk-import", path: importFile("since.jsonl", 1), since: "2026-01-01" }, "since"],
  ];
  for (const [body, message] of refusals) {
    const res = await desk.api("/api/imports/check", body);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(message);
  }
});

test("~/ names a path under HOME", async () => {
  importFile("tilde.jsonl", 1);
  const view = await finished(await startJob("check", { source: "desk-import", path: "~/tilde.jsonl" }));
  expect(view.progress.chats.new).toBe(1);
});
