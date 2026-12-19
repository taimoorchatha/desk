// The files step inside a whole import: the worker copies each message's
// files before writeChat stores the message, a check only measures them, and
// a zip is unpacked in the sandbox once for the job and removed after.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startJob, type JobDeps } from "../../src/import/job.ts";
import { createClock } from "../../src/node/clock.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { coreMigrations, eventsOfTypes } from "../../src/store/events.ts";
import type { EventData } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";
import { makeZip } from "./make-zip.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "desk-import-files-job-test-")));
const home = join(scratch, "home");
const savedHome = process.env.HOME;
const fixtures = join(import.meta.dir, "fixtures");
const PNG = Buffer.from("\x89PNG a screenshot");
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

beforeAll(() => {
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(scratch, { recursive: true, force: true });
});

function deskDeps(extra: Partial<JobDeps> = {}): JobDeps {
  const deskHome = mkdtempSync(join(scratch, "desk-"));
  const db = openDb(join(deskHome, "desk.db"));
  migrate(db, coreMigrations);
  return { db, node: "node-a", clock: createClock(), home: deskHome, freeBytes: () => Infinity, ...extra };
}

const storedFiles = (deps: JobDeps) =>
  eventsOfTypes(deps.db, ["import.message"]).flatMap((event) => (event.data as EventData["import.message"]).files ?? []);

// One chat whose message names a file each way a source can.
function exportFolder(): string {
  const folder = join(home, "harness");
  mkdirSync(join(folder, "files"), { recursive: true });
  writeFileSync(join(folder, "files", "shot.png"), PNG);
  writeFileSync(join(home, "secret.txt"), "SECRET");
  symlinkSync(join(home, "secret.txt"), join(folder, "files", "link.txt"));
  const attach = (name: string, mime: string, where: object) => ({ type: "attachment", chat: "c1", message: "m1", name, mime, ...where });
  const lines = [
    { desk_import: 1, source: "harness" },
    { type: "chat", id: "c1", title: "Files" },
    { type: "message", chat: "c1", id: "m1", role: "user", text: "see these" },
    attach("inline.png", "image/png", { base64: Buffer.from("inline").toString("base64") }),
    attach("shot.png", "image/png", { path: "files/shot.png" }),
    attach("link.txt", "text/plain", { path: "files/link.txt" }),
    attach("page.html", "text/html", { base64: Buffer.from("<b>").toString("base64") }),
  ];
  writeFileSync(join(folder, "chats.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n"));
  return join(folder, "chats.jsonl");
}

test("an import stores each message's files by sha256; a check and a same re-import copy none", async () => {
  const deps = deskDeps();
  const path = exportFolder();
  const store = join(deps.home, "imports", "files");

  const check = startJob(deps, { reader: "desk-import", path, write: false });
  await check.done;
  expect(check.progress.files).toEqual({ kept: 2, bytes: 6 + PNG.length, tooLarge: 0, otherType: 1, missing: 0, outside: 1 });
  expect(existsSync(store)).toBe(false);

  const job = startJob(deps, { reader: "desk-import", path, write: true });
  await job.done;
  expect(job.progress.status).toBe("done");
  expect(storedFiles(deps)).toEqual([
    { name: "inline.png", mime: "image/png", bytes: 6, sha256: sha(Buffer.from("inline")) },
    { name: "shot.png", mime: "image/png", bytes: PNG.length, sha256: sha(PNG) },
    { name: "link.txt", mime: "text/plain", bytes: 0 },
    { name: "page.html", mime: "text/html", bytes: 3 },
  ]);
  expect(readdirSync(store).sort()).toEqual([sha(Buffer.from("inline")), sha(PNG)].sort());
  expect(readFileSync(join(store, sha(PNG)))).toEqual(PNG);

  const again = startJob(deps, { reader: "desk-import", path, write: true });
  await again.done;
  expect(again.progress.chats.same).toBe(1);
  expect(again.progress.files.kept).toBe(0);
});

test("a message keeps at most 100 files; the rest are counted in the chat's skipped", async () => {
  const deps = deskDeps();
  const folder = join(home, "flood");
  mkdirSync(folder, { recursive: true });
  const attach = (i: number) => ({ type: "attachment", chat: "c1", message: "m1", name: `${i}.txt`, mime: "text/plain", base64: Buffer.from(`file ${i}`).toString("base64") });
  const lines = [
    { desk_import: 1, source: "harness" },
    { type: "chat", id: "c1", title: "Flood" },
    { type: "message", chat: "c1", id: "m1", role: "user", text: "many" },
    ...Array.from({ length: 150 }, (_, i) => attach(i)),
  ];
  writeFileSync(join(folder, "chats.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n"));

  const job = startJob(deps, { reader: "desk-import", path: join(folder, "chats.jsonl"), write: true });
  await job.done;
  expect(storedFiles(deps)).toHaveLength(100);
  expect(job.progress.files.kept).toBe(100);
  const [complete] = eventsOfTypes(deps.db, ["import.complete"]);
  expect((complete!.data as EventData["import.complete"]).skipped).toEqual({ "files past the first 100 in a message": 50 });
});

// The worker plans against the records at the start of the pass, desk
// against the log as it writes, so a chat named twice can be written from
// its start though the worker planned it as already there.
test("a chat a source names twice keeps its files, however desk then plans it", async () => {
  const deps = deskDeps();
  const message = (id: string, parent: string | null, parts: unknown[], type = "text") => ({
    id,
    parent,
    message: { id, author: { role: "user" }, create_time: 1772442001, content: { content_type: type, parts }, metadata: {} },
  });
  const picture = { content_type: "image_asset_pointer", asset_pointer: "file-service://file-img1" };
  const mapping = { u1: message("u1", null, ["first"]), u2: message("u2", "u1", ["second", picture], "multimodal_text") };
  const full = { id: "conv-x", title: "Picture", mapping, current_node: "u2" };
  const shorter = { ...full, mapping: { u1: mapping.u1 }, current_node: "u1" };
  const exportOf = (name: string, files: Record<string, unknown>) => {
    const folder = join(home, name);
    mkdirSync(folder, { recursive: true });
    for (const [file, conversations] of Object.entries(files)) writeFileSync(join(folder, file), JSON.stringify(conversations));
    writeFileSync(join(folder, "file-img1-pic.png"), PNG);
    return folder;
  };

  await startJob(deps, { reader: "chatgpt", path: exportOf("dup-a", { "conversations.json": [full] }), write: true }).done;
  const twice = exportOf("dup-b", { "conversations-000.json": [shorter], "conversations-001.json": [full] });
  await startJob(deps, { reader: "chatgpt", path: twice, write: true }).done;

  const pictures = eventsOfTypes(deps.db, ["import.message"]).filter((event) => (event.data as EventData["import.message"]).i === 1);
  expect(pictures.length).toBeGreaterThan(1);
  for (const event of pictures) expect((event.data as EventData["import.message"]).files?.[0]?.sha256).toBe(sha(PNG));
});

// A desk-import file whose lines name each `path` attachment, written into `folder`.
function namingFiles(folder: string, paths: string[]): string {
  const attach = (path: string) => ({ type: "attachment", chat: "c1", message: "m1", name: "notes.txt", mime: "text/plain", path });
  const lines = [{ desk_import: 1, source: "someone" }, { type: "chat", id: "c1", title: "Notes" }, { type: "message", chat: "c1", id: "m1", role: "user", text: "see" }, ...paths.map(attach)];
  writeFileSync(join(folder, "chats.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n"));
  return join(folder, "chats.jsonl");
}

test("a file saved in the home folder can't name ~/.ssh or desk's data folder", async () => {
  const deps = deskDeps();
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(join(home, ".desk"), { recursive: true });
  writeFileSync(join(home, ".ssh", "id_ed25519"), "-----BEGIN OPENSSH PRIVATE KEY----- fake");
  writeFileSync(join(home, ".desk", "permissions.json"), "{}");
  const path = namingFiles(home, [".ssh/id_ed25519", ".desk/permissions.json"]);
  const job = startJob(deps, { reader: "desk-import", path, write: true });
  await job.done;
  expect(job.progress.files).toMatchObject({ kept: 0, outside: 2 });
  expect(existsSync(join(deps.home, "imports", "files"))).toBe(false);
});

test("a file inside a hidden folder is never read", async () => {
  const deps = deskDeps();
  const folder = join(home, ".desk-old", "export");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "notes.txt"), "desk's own");
  const job = startJob(deps, { reader: "desk-import", path: namingFiles(folder, ["notes.txt"]), write: true });
  await job.done;
  expect(job.progress.files).toMatchObject({ kept: 0, outside: 1 });
});

test("oh-my-pi's blobs, beside its sessions, are copied", async () => {
  const deps = deskDeps();
  const job = startJob(deps, { reader: "oh-my-pi", path: join(fixtures, "oh-my-pi", "agent", "sessions"), write: true });
  await job.done;
  const blob = readFileSync(join(fixtures, "oh-my-pi", "agent", "blobs", "79ef31ac2846673973481d578566d85d6931726b76857726b4ba341e7a0f2b74"));
  expect(storedFiles(deps).map((file) => file.sha256)).toContain(sha(blob));
  expect(job.progress.files.outside).toBe(0);
});

const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);

describe.skipIf(noSandbox)("a ChatGPT export zip", () => {
  test("is unpacked for the job, its files copied, a bad entry named, and the temp folder removed", async () => {
    const chatgpt = join(fixtures, "chatgpt");
    const entries = readdirSync(chatgpt).map((name) => ({ name, data: readFileSync(join(chatgpt, name)) }));
    const zip = join(home, "chatgpt-export.zip");
    writeFileSync(zip, makeZip([...entries, { name: "../escape.txt", data: "escaped" }]));
    const asked: string[] = [];
    const deps = deskDeps({
      freeBytes: (folder) => {
        asked.push(folder);
        return Infinity;
      },
    });

    const job = startJob(deps, { reader: "chatgpt", path: zip, write: true });
    await job.done;
    expect(job.progress.status).toBe("done");
    expect(job.progress.problems.first).toContainEqual({ problem: "this entry names a place outside the zip, so it is left out", file: "../escape.txt" });
    const png = readFileSync(join(chatgpt, "file-abc123-diagram.png"));
    expect(storedFiles(deps)).toContainEqual({ name: "file-abc123-diagram.png", mime: "image/png", bytes: png.length, sha256: sha(png) });

    const temp = asked.find((folder) => folder.includes("desk-import-"));
    expect(temp).toBeDefined();
    expect(existsSync(temp!)).toBe(false);
  });

  test("with many links lists only the first 100 problems, and counts them all", async () => {
    const links = Array.from({ length: 150 }, (_, i) => ({ name: `link-${i}`, data: "/etc/hosts", link: true as const }));
    const zip = join(home, "chatgpt-links.zip");
    writeFileSync(zip, makeZip([{ name: "conversations.json", data: "[]" }, ...links]));
    const check = startJob(deskDeps(), { reader: "chatgpt", path: zip, write: false });
    await check.done;
    expect(check.progress.problems.count).toBe(150);
    expect(check.progress.problems.first).toHaveLength(100);
  });

  // Info-ZIP gives each folder the mode the zip names.
  test("with folders it marks read-only or locked imports, and its temp folder is removed", async () => {
    const chatgpt = join(fixtures, "chatgpt");
    const entries = readdirSync(chatgpt).map((name) => ({ name, data: readFileSync(join(chatgpt, name)) }));
    const zip = join(home, "chatgpt-modes.zip");
    const folders = [
      { name: "readonly/", data: "", mode: 0o040555 },
      { name: "readonly/a.txt", data: "a" },
      { name: "locked/", data: "", mode: 0o040000 },
      { name: "locked/b.txt", data: "b" },
    ];
    writeFileSync(zip, makeZip([...entries, ...folders]));
    const asked: string[] = [];
    const deps = deskDeps({
      freeBytes: (folder) => {
        asked.push(folder);
        return Infinity;
      },
    });

    const job = startJob(deps, { reader: "chatgpt", path: zip, write: true });
    await job.done;
    expect(job.progress.error).toBeUndefined();
    expect(job.progress.status).toBe("done");
    const temp = asked.find((folder) => folder.includes("desk-import-"));
    expect(existsSync(temp!)).toBe(false);
  });
});
