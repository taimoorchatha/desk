import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { JobProgress } from "../../src/import/job.ts";
import { claudeCodeReader } from "../../src/import/readers/claude-code.ts";
import { listMemories, MAX_PER_SCOPE, saveMemory } from "../../src/memory/store.ts";
import { appendEvent } from "../../src/store/events.ts";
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
// (with an image, and `attachments`, on the first) and an answer.
function importFile(name: string, count: number, attachments: object[] = []): string {
  const lines: object[] = [{ desk_import: 1, source: "work-harness" }];
  for (let n = 0; n < count; n++) {
    lines.push({ type: "chat", id: `c${n}`, title: `Chat ${n}`, created_at: `2026-03-0${(n % 9) + 1}T09:00:00Z` });
    lines.push({ type: "message", chat: `c${n}`, id: `q${n}`, role: "user", text: `question ${n} about walrus ${n === 0 ? KEY : ""}` });
    if (n === 0) lines.push({ type: "attachment", chat: "c0", message: "q0", name: "shot.png", mime: "image/png", base64: PNG }, ...attachments);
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
  const hits = (await (await desk.api("/api/search?q=walrus")).json()) as { messages: unknown[] };
  expect(hits.messages).toHaveLength(3);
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

// ---------- Records, pages, undo and files ----------

type RecordView = { thread: string; title: string; source: string; id: string; batch: string; messages: number; hidden: boolean; createdAt?: string };
type Page = { messages: { id: string; cursor: number; type: string; data: { i: number; text: string; files?: { name: string; sha256?: string }[] } }[]; next: number | null; through?: number | null };

async function importNow(name: string, count: number, attachments: object[] = []): Promise<string> {
  const view = await finished(await startJob("start", { source: "desk-import", path: importFile(name, count, attachments) }));
  expect(view.progress.status).toBe("done");
  return view.id;
}

async function records(): Promise<RecordView[]> {
  const res = await desk.api("/api/imports/records");
  expect(res.status).toBe(200);
  return ((await res.json()) as { records: RecordView[] }).records;
}

const byTitle = async (title: string) => (await records()).find((record) => record.title === title)!;

test("records lists finished imports, newest first by their own dates", async () => {
  const batch = await importNow("records.jsonl", 3);
  // A record cut off before its import.complete is not listed.
  const imported = { source: "work-harness", id: "cut", batch, format: 1 as const };
  const created = { title: "Cut off", model: "unknown", effort: "medium" as const, system: "", kind: "imported" as const, imported };
  appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: "cut-thread", type: "thread.created", data: created });

  const listed = await records();
  expect(listed.map((record) => record.title)).toEqual(["Chat 2", "Chat 1", "Chat 0"]);
  expect(listed[2]).toMatchObject({ source: "work-harness", id: "c0", batch, messages: 2, hidden: false, createdAt: "2026-03-01T09:00:00Z" });
});

test("records nest under their source's parent chats; a new parent is one import.parent, an unchanged one none", async () => {
  // c1 and c2 sit under c0; c3 names a parent the file doesn't have.
  const parentOf: Record<string, string> = { c1: "c0", c2: "c0", c3: "gone" };
  const file = (parents: Record<string, string>) => {
    const lines: object[] = [{ desk_import: 1, source: "work-harness" }];
    for (const id of ["c0", "c1", "c2", "c3"]) {
      lines.push({ type: "chat", id, title: `Chat ${id}`, parent: parents[id] });
      lines.push({ type: "message", chat: id, role: "user", text: `question ${id}` });
    }
    const path = join(fakeHome, "parents.jsonl");
    writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n"));
    return path;
  };
  const run = async (parents: Record<string, string>) => {
    const view = await finished(await startJob("start", { source: "desk-import", path: file(parents) }));
    expect(view.progress.status).toBe("done");
  };
  const parents = async () => {
    const listed = (await records()) as (RecordView & { parent?: string })[];
    const idOf = new Map(listed.map((record) => [record.thread, record.id]));
    return Object.fromEntries(listed.map((record) => [record.id, record.parent && idOf.get(record.parent)]));
  };
  const linkEvents = () => desk.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events WHERE type = 'import.parent'").get()!.n;

  await run(parentOf);
  expect(await parents()).toEqual({ c0: undefined, c1: "c0", c2: "c0", c3: undefined });
  expect(linkEvents()).toBe(3);
  await run(parentOf);
  expect(linkEvents()).toBe(3);
  // c2 moves under c1, and c1 back to the top.
  await run({ c2: "c1", c3: "gone" });
  expect(await parents()).toEqual({ c0: undefined, c1: undefined, c2: "c1", c3: undefined });
  expect(linkEvents()).toBe(5);
  expect(importedThreads()).toHaveLength(4);
});

test("a record's messages come a page at a time, and only a record's", async () => {
  await importNow("pages.jsonl", 1);
  const { thread } = await byTitle("Chat 0");
  const page = async (query: string) => (await (await desk.api(`/api/imports/records/${thread}/messages${query}`)).json()) as Page;

  const first = await page("?limit=1");
  expect(first.messages.map((message) => message.data.i)).toEqual([0]);
  expect(first.messages[0]!.type).toBe("import.message");
  const second = await page(`?limit=1&after=${first.next}`);
  expect(second.messages.map((message) => message.data.i)).toEqual([1]);
  expect((await page(`?limit=1&after=${second.next}`)).messages).toEqual([]);
  expect((await page("")).next).toBeNull();
  // A chat that continues it in place learns where its carried part ends.
  expect((await page(`?limit=1&through=${second.messages[0]!.id}`)).through).toBe(second.messages[0]!.cursor);
  expect((await page(`?before=${second.next! + 1}&through=nope`)).through).toBeNull();

  expect((await desk.api(`/api/imports/records/${thread}/messages?limit=201`)).status).toBe(400);
  const plain = ((await (await desk.api("/api/threads", {})).json()) as { id: string }).id;
  expect((await desk.api(`/api/imports/records/${plain}/messages`)).status).toBe(404);
});

test("undo hides a batch from the list and search, and restore brings it back", async () => {
  const batch = await importNow("undo.jsonl", 2);
  const hide = (hidden: unknown) => desk.api(`/api/imports/batches/${batch}/hide`, { hidden });
  const walrus = async () => ((await (await desk.api("/api/search?q=walrus")).json()) as { messages: unknown[] }).messages.length;
  expect(await walrus()).toBe(2);

  expect(await (await hide(true)).json()).toEqual({ batch, hidden: true, chats: 2, memories: 0, full: 0 });
  expect((await records()).every((record) => record.hidden)).toBe(true);
  expect(await walrus()).toBe(0);
  const published = frames.flatMap((frame) => (frame.type === "event" && frame.event.type === "import.hidden" ? [frame.event.thread] : []));
  expect(published).toHaveLength(2);
  expect(((await (await hide(true)).json()) as { chats: number }).chats).toBe(0);

  expect(((await (await hide(false)).json()) as { chats: number }).chats).toBe(2);
  expect((await records()).some((record) => record.hidden)).toBe(false);
  expect(await walrus()).toBe(2);

  expect((await hide("yes")).status).toBe(400);
  const running = await startJob("start", { source: "desk-import", path: importFile("running.jsonl", 200) });
  expect((await desk.api(`/api/imports/batches/${running}/hide`, { hidden: true })).status).toBe(409);
  await finished(running);
  expect((await desk.api(`/api/imports/batches/${running}/hide`, { hidden: true })).status).toBe(200);
  expect((await desk.api("/api/imports/batches/no-such-batch/hide", { hidden: true })).status).toBe(404);
});

test("a file of memories alone imports them unreviewed; undo forgets them, and the tabs hear it", async () => {
  const lines = [{ desk_import: 1, source: "desk" }, { type: "memory", id: "mem-0c0ffe", text: "Tests run with bun test.", scope: "owner" }];
  const path = join(fakeHome, "memories.jsonl");
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n"));
  const check = await finished(await startJob("check", { source: "desk-import", path }));
  expect(check.progress.memories).toEqual({ new: 1, same: 0 });
  const batch = (await finished(await startJob("start", { source: "desk-import", path }))).id;
  expect(listMemories(desk.db)).toMatchObject([{ id: "mem-0c0ffe", by: { import: batch }, reviewed: false, forgotten: false }]);

  const hide = (hidden: boolean) => desk.api(`/api/imports/batches/${batch}/hide`, { hidden });
  expect(await (await hide(true)).json()).toEqual({ batch, hidden: true, chats: 0, memories: 1, full: 0 });
  expect(listMemories(desk.db)[0]!.forgotten).toBe(true);
  const memoryFrames = frames.flatMap((frame) => (frame.type === "event" && frame.event.thread === "memory" ? [frame.event.type] : []));
  expect(memoryFrames).toEqual(["memory.saved", "memory.forgotten"]);
  expect(await (await hide(false)).json()).toEqual({ batch, hidden: false, chats: 0, memories: 1, full: 0 });
  expect(listMemories(desk.db)[0]!.forgotten).toBe(false);

  // Restoring into a full scope says why the memory stays forgotten.
  await hide(true);
  for (let i = 0; i < MAX_PER_SCOPE; i++) saveMemory(desk.db, desk.deps.node, desk.deps.clock, { text: `Owner note ${i}`, scope: "owner", by: { owner: true }, reviewed: true });
  const full = "Every chat already has 150 memories, the most an import fills; forget some in Settings → Memory.";
  expect(await (await hide(false)).json()).toEqual({ batch, hidden: false, chats: 0, memories: 0, full: 1, reason: full });
});

test("an undo and a restore sent together: the second is refused, and the batch ends in one state", async () => {
  // Over HIDE_SLICE (300) records, so the first request yields between slices.
  const batch = await importNow("together.jsonl", 900);
  const hide = (hidden: boolean) => desk.api(`/api/imports/batches/${batch}/hide`, { hidden });
  const answers = await Promise.all([hide(true), hide(false)]);
  expect(answers.map((res) => res.status).sort()).toEqual([200, 409]);

  const hiddenCount = (await records()).filter((record) => record.hidden).length;
  expect([0, 900]).toContain(hiddenCount);
  const { written } = desk.db.query<{ written: number }, []>("SELECT COUNT(*) AS written FROM events WHERE type = 'import.hidden'").get()!;
  expect(written).toBe(hiddenCount);
  // Once the first has finished, the batch takes another.
  expect((await hide(false)).status).toBe(200);
}, 60_000);

test("a kept file is served as the type its record names, an SVG only as a download", async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64");
  await importNow("files.jsonl", 1, [{ type: "attachment", chat: "c0", message: "q0", name: "it's (a) \"logo\".svg", mime: "image/svg+xml", base64: svg }]);
  const { thread } = await byTitle("Chat 0");
  const page = (await (await desk.api(`/api/imports/records/${thread}/messages`)).json()) as Page;
  const [question, answer] = page.messages;
  const files = question!.data.files!;
  const sha = (name: string) => files.find((file) => file.name.endsWith(name))!.sha256!;

  const png = await desk.api(`/api/imports/files/${sha(".png")}?event=${question!.id}`);
  expect(png.status).toBe(200);
  expect(png.headers.get("content-type")).toBe("image/png");
  expect(png.headers.get("x-content-type-options")).toBe("nosniff");
  expect(png.headers.get("content-disposition")).toBeNull();
  expect(Buffer.from(await png.arrayBuffer()).toString("base64")).toBe(PNG);

  const logo = await desk.api(`/api/imports/files/${sha(".svg")}?event=${question!.id}`);
  expect(logo.headers.get("content-type")).toBe("image/svg+xml");
  expect(logo.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''it%27s%20%28a%29%20%22logo%22.svg");

  expect((await desk.api(`/api/imports/files/${sha(".png")}`)).status).toBe(400);
  expect((await desk.api(`/api/imports/files/${sha(".png")}?thread=${thread}`)).status).toBe(400);
  expect((await desk.api(`/api/imports/files/not-a-hash?event=${question!.id}`)).status).toBe(400);
  // Only the message that holds the file names it: not another of the
  // record's messages, nor an event that isn't an imported message.
  expect((await desk.api(`/api/imports/files/${sha(".png")}?event=${answer!.id}`)).status).toBe(404);
  const created = desk.db.query<{ id: string }, [string]>("SELECT id FROM events WHERE thread = ? AND type = 'thread.created'").get(thread)!;
  expect((await desk.api(`/api/imports/files/${sha(".png")}?event=${created.id}`)).status).toBe(404);
  expect((await desk.api(`/api/imports/files/${sha(".png")}?event=no-such-event`)).status).toBe(404);
  const plain = ((await (await desk.api("/api/threads", {})).json()) as { id: string }).id;
  const inPlain = appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: plain, type: "import.message", data: { i: 0, role: "user", text: "hi", files: [files[0]!] } });
  expect((await desk.api(`/api/imports/files/${sha(".png")}?event=${inPlain.id}`)).status).toBe(404);
});

test("a file is never served as a type desk doesn't keep, whatever its record says", async () => {
  await importNow("html.jsonl", 1);
  const { thread, batch } = await byTitle("Chat 0");
  const page = (await (await desk.api(`/api/imports/records/${thread}/messages`)).json()) as Page;
  const stored = page.messages[0]!.data.files![0]!.sha256!;
  // Another record that names the same stored bytes as HTML.
  const imported = { source: "elsewhere", id: "h", batch, format: 1 as const };
  const created = { title: "Forged", model: "unknown", effort: "medium" as const, system: "", kind: "imported" as const, imported };
  appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: "forged", type: "thread.created", data: created });
  const message = { i: 0, role: "user" as const, text: "hi", files: [{ name: "page.html", mime: "text/html", bytes: 100, sha256: stored }] };
  const forged = appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: "forged", type: "import.message", data: message });

  expect((await desk.api(`/api/imports/files/${stored}?event=${forged.id}`)).status).toBe(404);
  expect((await desk.api(`/api/imports/files/${stored}?event=${page.messages[0]!.id}`)).status).toBe(200);
});

test("a kept file whose name was cut through an emoji still downloads", async () => {
  const pdf = Buffer.from("%PDF-1.4\n%%EOF\n").toString("base64");
  // 254 letters and an emoji: the name is kept to 255 code units, half the emoji.
  const name = `${"a".repeat(254)}\u{1F600}.pdf`;
  await importNow("cut.jsonl", 1, [{ type: "attachment", chat: "c0", message: "q0", name, mime: "application/pdf", base64: pdf }]);
  const { thread } = await byTitle("Chat 0");
  const page = (await (await desk.api(`/api/imports/records/${thread}/messages`)).json()) as Page;
  const question = page.messages[0]!;
  const sha = question.data.files!.find((file) => file.name.startsWith("aaa"))!.sha256!;

  const res = await desk.api(`/api/imports/files/${sha}?event=${question.id}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-disposition")).toEndWith("%EF%BF%BD");
});
