import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importHash } from "../../src/import/events.ts";
import { keyOf } from "../../src/import/existing.ts";
import type { FromWorker, WorkerStart } from "../../src/import/worker.ts";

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
  const { worker, got } = startWorker({ reader: "desk-import", path: importFile("ten.jsonl", 10), secrets: "replace", known: {} });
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
    const { worker, got } = startWorker({ reader: "desk-import", path, secrets, known: { [keyOf("work-harness", "s1")]: 1 } });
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
  const missing = startWorker({ reader: "nowhere", path: scratch, secrets: "replace", known: {} });
  await until(() => missing.got.length > 0);
  expect(missing.got).toEqual([{ failed: "desk has no reader named nowhere" }]);
  missing.worker.terminate();

  const path = importFile("problem.jsonl", 1, [{ type: "message", chat: "c0", role: "user" }]);
  const { worker, got } = startWorker({ reader: "desk-import", path, secrets: "replace", known: {} });
  await until(() => got.some((message) => "done" in message));
  expect(got.filter((message) => "problem" in message)).toHaveLength(1);
  worker.terminate();
});
