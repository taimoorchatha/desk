import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImportedChat, ReadProblem } from "../../src/import/form.ts";
import { deskImportReader } from "../../src/import/readers/desk-import.ts";
import { bigLines, DEFAULT_CHATS, DEFAULT_ITEMS, itemsInChat, needleFor, writeBig } from "./make-big.ts";

const scratch = mkdtempSync(join(tmpdir(), "make-big-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function readAll(path: string) {
  const chats: ImportedChat[] = [];
  const problems: ReadProblem[] = [];
  for await (const found of deskImportReader.read(path, {})) {
    if ("problem" in found) problems.push(found);
    else chats.push(found);
  }
  return { chats, problems };
}

test("the default shape is the owner's 1,500 chats and 494,000 items, none left over", () => {
  let total = 0;
  for (let chat = 1; chat <= DEFAULT_CHATS; chat++) total += itemsInChat(chat, DEFAULT_CHATS, DEFAULT_ITEMS);
  expect(total).toBe(494_000);
  expect(itemsInChat(1, DEFAULT_CHATS, DEFAULT_ITEMS)).toBe(330);
  expect(itemsInChat(DEFAULT_CHATS, DEFAULT_CHATS, DEFAULT_ITEMS)).toBe(329);
});

test("desk's own reader takes the file whole: every chat, every item, no problem", async () => {
  const path = join(scratch, "small.jsonl");
  await writeBig(path, 7, 53);
  const { chats, problems } = await readAll(path);
  expect(problems).toEqual([]);
  expect(chats).toHaveLength(7);
  expect(chats.map((chat) => chat.items.length)).toEqual([8, 8, 8, 8, 7, 7, 7]);
  expect(chats.every((chat) => chat.source === "synthetic-big")).toBe(true);
  expect(chats.every((chat) => Object.keys(chat.skipped).length === 0)).toBe(true);
});

test("each chat's own word is in its first message and nowhere else", async () => {
  const path = join(scratch, "needles.jsonl");
  await writeBig(path, 12, 120);
  const text = readFileSync(path, "utf8");
  for (let chat = 1; chat <= 12; chat++) {
    const lines = text.split("\n").filter((line) => line.includes(`"${needleFor(chat)}`) || line.includes(` ${needleFor(chat)}"`));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`"chat":"big-${chat}"`);
  }
});

test("calls and results pair up, and titles differ", async () => {
  const path = join(scratch, "pairs.jsonl");
  await writeBig(path, 3, 30);
  const { chats } = await readAll(path);
  for (const chat of chats) {
    const calls = chat.items.filter((item) => item.kind === "call").map((item) => (item as { id: string }).id);
    const answered = chat.items.filter((item) => item.kind === "result").map((item) => (item as { call: string }).call);
    expect(calls.length).toBeGreaterThan(0);
    expect(answered).toEqual(calls);
  }
  expect(new Set(chats.map((chat) => chat.title)).size).toBe(3);
});

test("the same arguments write the same bytes, and the file holds nothing that looks like a secret", () => {
  const first = [...bigLines(5, 40)].join("\n");
  const second = [...bigLines(5, 40)].join("\n");
  expect(second).toBe(first);
  expect(first).not.toMatch(/sk-|AKIA|PRIVATE KEY|PASSWORD|TOKEN/);
});

test("run from the command line it writes the file it is asked for", async () => {
  const path = join(scratch, "cli.jsonl");
  const run = Bun.spawn([process.execPath, join(import.meta.dir, "make-big.ts"), path, "--chats", "4", "--items", "9"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(run.stdout).text();
  expect(await run.exited).toBe(0);
  expect(out).toContain(`wrote 4 chats and 9 items to ${path}`);
  expect(out).toContain("needle4");
  const { chats } = await readAll(path);
  expect(chats.map((chat) => chat.items.length)).toEqual([3, 2, 2, 2]);

  const bad = Bun.spawn([process.execPath, join(import.meta.dir, "make-big.ts"), path, "--chats", "5", "--items", "3"], { stdout: "pipe", stderr: "pipe" });
  expect(await bad.exited).not.toBe(0);
});
