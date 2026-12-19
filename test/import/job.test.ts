import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importHash } from "../../src/import/events.ts";
import { existingRecords, keyOf } from "../../src/import/existing.ts";
import { FILE_LIMITS } from "../../src/import/files.ts";
import { startJob, type JobDeps } from "../../src/import/job.ts";
import type { FromWorker, WorkerStart } from "../../src/import/worker.ts";
import { createBus } from "../../src/bus.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { coreMigrations, eventsAfter, eventsOfTypes } from "../../src/store/events.ts";

const scratch = mkdtempSync(join(tmpdir(), "desk-import-job-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const KEY = "sk-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5";

// A desk-import file of `count` chats, each a question and an answer.
function importFile(name: string, count: number, extra: object[] = []): string {
  const lines: object[] = [{ desk_import: 1, source: "work-harness" }];
  for (let n = 0; n < count; n++) {
    lines.push({ type: "chat", id: `c${n}`, title: `Chat ${n}` });
    lines.push({ type: "message", chat: `c${n}`, role: "user", text: `question ${n}` });
    lines.push({ type: "message", chat: `c${n}`, role: "assistant", text: `answer ${n}` });
  }
  const path = join(scratch, name);
  writeFileSync(path, [...lines, ...extra].map((line) => JSON.stringify(line)).join("\n"));
  return path;
}

// A worker started on `start`, with every message it sent so far.
function startWorker(start: WorkerStart) {
  const worker = new Worker(new URL("../../src/import/worker.ts", import.meta.url).href);
  const got: FromWorker[] = [];
  worker.onmessage = (event: MessageEvent<FromWorker>) => got.push(event.data);
  worker.postMessage(start);
  return { worker, got };
}

// A check's start: no earlier records, files only measured.
function checkStart(reader: string, path: string, more: Partial<WorkerStart> = {}): WorkerStart {
  return { reader, path, secrets: "replace", records: {}, files: { limits: FILE_LIMITS, home: "/home-of-nobody", hidden: [] }, ...more };
}

async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; !done(); tries++) {
    if (tries > 500) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

const chatsIn = (got: FromWorker[]) => got.flatMap((message) => ("chat" in message ? [message.chat] : []));

// Not imported from worker.ts: importing it would run its message handler here.
const WAITING = 4;

test("the worker posts at most 4 chats that desk hasn't taken", async () => {
  const { worker, got } = startWorker(checkStart("desk-import", importFile("ten.jsonl", 10)));
  await until(() => chatsIn(got).length === WAITING);
  await Bun.sleep(100);
  expect(chatsIn(got).length).toBe(WAITING);

  for (let taken = 1; taken <= 6; taken++) worker.postMessage("next");
  await until(() => got.some((message) => "done" in message));
  expect(chatsIn(got).map((chat) => chat.chat.id)).toEqual(["c0", "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9"]);
  worker.terminate();
});

test("secrets are replaced, or only flagged, and the hash is the same either way", async () => {
  const lines = [
    { type: "chat", id: "s1", title: `About ${KEY}` },
    { type: "message", chat: "s1", role: "user", text: `my key is ${KEY}` },
    { type: "call", chat: "s1", id: "k1", name: "shell", input: { command: `echo ${KEY}` } },
  ];
  const path = importFile("secret.jsonl", 0, lines);
  const readOne = async (secrets: WorkerStart["secrets"]) => {
    const { worker, got } = startWorker(checkStart("desk-import", path, { secrets, records: { [keyOf("work-harness", "s1")]: { thread: "r1", messages: 1, hash: "earlier", next: 1, finished: true, importedOn: "2026-12-01" } } }));
    await until(() => got.some((message) => "done" in message));
    worker.terminate();
    return chatsIn(got)[0]!;
  };
  const replaced = await readOne("replace");
  const flagged = await readOne("flag");

  expect(JSON.stringify(replaced.chat)).not.toContain(KEY);
  expect(replaced.chat.title).toBe("About [redacted: openai key]");
  expect(replaced.findings.map(({ message, replaced }) => [message, replaced])).toEqual([[0, true], [1, true], [undefined, true]]);
  expect(replaced.hash).toBe(importHash(replaced.chat.items));
  expect(replaced.prefixHash).toBe(importHash(replaced.chat.items, 1));
  expect(replaced.findings[0]!.mask).not.toContain(KEY.slice(3));

  expect(flagged.chat.title).toBe(`About ${KEY}`);
  expect(flagged.chat.items[0]).toMatchObject({ text: `my key is ${KEY}` });
  expect(flagged.findings.every((finding) => !finding.replaced)).toBe(true);
  expect(flagged.hash).toBe(replaced.hash);
});

test("a reader desk doesn't have fails, and a read problem is passed on", async () => {
  const missing = startWorker(checkStart("nowhere", scratch));
  await until(() => missing.got.length > 0);
  expect(missing.got).toEqual([{ failed: "desk has no reader named nowhere" }]);
  missing.worker.terminate();

  const path = importFile("problem.jsonl", 1, [{ type: "message", chat: "c0", role: "user" }]);
  const { worker, got } = startWorker(checkStart("desk-import", path));
  await until(() => got.some((message) => "done" in message));
  expect(got.filter((message) => "problem" in message)).toHaveLength(1);
  worker.terminate();
});

// A desk on a file database in its own folder, so the WAL is real.
function deskDeps(extra: Partial<JobDeps> = {}): JobDeps {
  const home = mkdtempSync(join(scratch, "home-"));
  const db = openDb(join(home, "desk.db"));
  migrate(db, coreMigrations);
  return { db, node: "node-a", clock: createClock(), home, freeBytes: () => Infinity, ...extra };
}

test("a check counts what would come in and writes nothing; an import writes it", async () => {
  const deps = deskDeps();
  const path = importFile("three.jsonl", 3, [{ type: "message", chat: "c2", role: "user" }]);
  const check = startJob(deps, { reader: "desk-import", path, write: false });
  await check.done;
  expect(check.progress).toMatchObject({ status: "done", chats: { new: 3, same: 0 }, messages: 6, written: 0 });
  expect(check.progress.problems).toMatchObject({ count: 1, first: [{ line: 11 }] });
  expect(check.progress.bytes).toBeGreaterThan(0);
  expect(eventsAfter(deps.db, 0)).toEqual([]);

  const job = startJob(deps, { reader: "desk-import", path, write: true });
  await job.done;
  expect(job.progress).toMatchObject({ status: "done", chats: { new: 3 }, messages: 6, written: 6 });
  expect(existingRecords(deps.db).size).toBe(3);
  expect(statSync(join(deps.home, "desk.db-wal")).size).toBe(0);

  const again = startJob(deps, { reader: "desk-import", path, write: true });
  await again.done;
  expect(again.progress).toMatchObject({ chats: { new: 0, same: 3 }, messages: 0, written: 0 });
});

test("an import the disk can't hold is refused before anything is written", async () => {
  const deps = deskDeps({ freeBytes: () => 1024 ** 3 + 100 });
  const job = startJob(deps, { reader: "desk-import", path: importFile("two.jsonl", 2), write: true });
  await job.done;
  expect(job.progress.status).toBe("failed");
  expect(job.progress.error).toContain("desk keeps 1 GB spare");
  expect(eventsAfter(deps.db, 0)).toEqual([]);
});

test("a cancel stops between slices; the next import finishes the cut-off chat", async () => {
  const bus = createBus();
  const deps = deskDeps({ bus, slices: { events: 1, ms: Infinity, yields: true } });
  const path = importFile("twenty.jsonl", 20);
  let created = 0;
  const job = startJob(deps, { reader: "desk-import", path, write: true });
  bus.subscribe((frame) => frame.type === "event" && frame.event.type === "thread.created" && ++created === 3 && job.cancel());
  await job.done;
  expect(job.progress.status).toBe("cancelled");
  expect(job.progress.written).toBe(4);
  const records = [...existingRecords(deps.db).values()];
  expect(records.map((record) => record.finished)).toEqual([true, true, false]);

  const again = startJob(deps, { reader: "desk-import", path, write: true });
  await again.done;
  expect(again.progress).toMatchObject({ status: "done", chats: { same: 2, unfinished: 1, new: 17 }, messages: 36 });
  expect([...existingRecords(deps.db).values()].every((record) => record.finished && record.messages === 2)).toBe(true);
});

test("the job's last checkpoint doesn't wait for another program reading desk.db", async () => {
  const deps = deskDeps();
  const other = openDb(join(deps.home, "desk.db"));
  other.run("BEGIN");
  other.query("SELECT count(*) FROM events").get();
  let longest = 0;
  let last = performance.now();
  const meter = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 5);
  const job = startJob(deps, { reader: "desk-import", path: importFile("busy.jsonl", 3), write: true });
  await job.done;
  await Bun.sleep(20);
  clearInterval(meter);
  other.run("COMMIT");
  other.close();
  expect(job.progress.status).toBe("done");
  // Waiting out busy_timeout would stop desk's thread for 5 s.
  expect(longest).toBeLessThan(1000);
});

test("the dry run lists only the secrets it will write, and never shows one in a label", async () => {
  const deps = deskDeps();
  const chat = [
    { type: "chat", id: "s1", title: `About ${KEY}` },
    { type: "message", chat: "s1", role: "user", text: `my key is ${KEY}` },
  ];
  const path = importFile("secret-once.jsonl", 0, chat);
  await startJob(deps, { reader: "desk-import", path, write: true }).done;
  const same = startJob(deps, { reader: "desk-import", path, write: false });
  await same.done;
  expect(same.progress.chats.same).toBe(1);
  expect(same.progress.secrets).toEqual({ count: 0, byKind: {}, byChat: [], first: [] });

  const longer = [...chat, { type: "message", chat: "s1", role: "assistant", text: `again ${KEY}` }];
  const grown = startJob(deps, { reader: "desk-import", path: importFile("secret-grown.jsonl", 0, longer), write: false, flagSecrets: true });
  await grown.done;
  expect(grown.progress.chats.grown).toBe(1);
  expect(grown.progress.secrets.first.map((each) => [each.chat, each.message])).toEqual([["About [redacted: openai key]", 1]]);
  expect(grown.progress.secrets.byChat).toEqual([{ chat: "About [redacted: openai key]", count: 1 }]);
  expect(JSON.stringify(grown.progress)).not.toContain(KEY);
});

test("progress keeps totals and only the first 100 problems and secrets", async () => {
  const deps = deskDeps();
  const lines = 200_000;
  const bad = join(scratch, "bad.jsonl");
  writeFileSync(bad, JSON.stringify({ desk_import: 1, source: "x" }) + "\n" + "x\n".repeat(lines));
  const check = startJob(deps, { reader: "desk-import", path: bad, write: false });
  await check.done;
  expect(check.progress.problems.count).toBe(lines);
  expect(check.progress.problems.first).toHaveLength(100);

  const leaky = [{ type: "chat", id: "s1" }];
  for (let n = 0; n < 150; n++) leaky.push({ type: "message", chat: "s1", role: "user", text: `${KEY} and ${KEY}` } as never);
  const secrets = startJob(deps, { reader: "desk-import", path: importFile("leaky.jsonl", 0, leaky), write: false });
  await secrets.done;
  expect(secrets.progress.secrets).toMatchObject({ count: 300, byKind: { "openai key": 300 }, byChat: [{ chat: "s1", count: 300 }] });
  expect(secrets.progress.secrets.first).toHaveLength(100);
  expect(JSON.stringify([check.progress, secrets.progress]).length).toBeLessThan(30_000);
}, 30_000);

test("a second import while one writes is refused, so no chat is written twice", async () => {
  const deps = deskDeps();
  const path = importFile("five.jsonl", 5);
  const first = startJob(deps, { reader: "desk-import", path, write: true });
  const second = startJob(deps, { reader: "desk-import", path, write: true });
  const check = startJob(deps, { reader: "desk-import", path, write: false });
  await Promise.all([first.done, second.done, check.done]);
  expect(second.progress).toMatchObject({ status: "failed", error: "Another import is writing to desk; wait for it to finish, or cancel it." });
  expect(check.progress.status).toBe("done");
  expect(eventsOfTypes(deps.db, ["thread.created"])).toHaveLength(5);

  const after = startJob(deps, { reader: "desk-import", path, write: true });
  await after.done;
  expect(after.progress).toMatchObject({ status: "done", chats: { same: 5 } });
});

test("two imports resuming the same unfinished chat write its items once", async () => {
  const bus = createBus();
  const deps = deskDeps({ bus, slices: { events: 100, ms: Infinity, yields: true } });
  const long = [{ type: "chat", id: "big" }];
  for (let n = 0; n < 600; n++) long.push({ type: "message", chat: "big", role: "user", text: `item ${n}` } as never);
  const path = importFile("big.jsonl", 0, long);
  const cut = startJob(deps, { reader: "desk-import", path, write: true });
  bus.subscribe((frame) => frame.type === "event" && frame.event.type === "thread.created" && cut.cancel());
  await cut.done;
  expect(cut.progress.status).toBe("cancelled");

  const jobs = [startJob(deps, { reader: "desk-import", path, write: true }), startJob(deps, { reader: "desk-import", path, write: true })];
  await Promise.all(jobs.map((job) => job.done));
  expect(eventsOfTypes(deps.db, ["import.message"])).toHaveLength(600);
});

test("the disk estimate covers what desk.db grows by, in any script", async () => {
  for (const words of ["lorem ipsum dolor sit amet ", "日本語の文章です。"]) {
    const deps = deskDeps();
    const lines: object[] = [];
    for (let c = 0; c < 40; c++) {
      lines.push({ type: "chat", id: `c${c}`, title: `Chat ${c}` });
      for (let n = 0; n < 30; n++) lines.push({ type: "message", chat: `c${c}`, role: "user", text: `${n} ${words.repeat(40)}` });
    }
    const dbFiles = () => statSync(join(deps.home, "desk.db")).size + statSync(join(deps.home, "desk.db-wal")).size;
    deps.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const before = dbFiles();
    const job = startJob(deps, { reader: "desk-import", path: importFile(`script-${words.length}.jsonl`, 0, lines), write: true });
    await job.done;
    expect(job.progress.status).toBe("done");
    expect(job.progress.bytes).toBeGreaterThanOrEqual(dbFiles() - before);
  }
});
