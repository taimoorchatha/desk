import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { ohMyPiReader, piReader } from "../../../src/import/readers/pi.ts";
import { readAll } from "./helpers.ts";

const fixtures = join(import.meta.dir, "..", "fixtures");
const piAgent = join(fixtures, "pi", "agent");
const ompAgent = join(fixtures, "oh-my-pi", "agent");
const scratch = mkdtempSync(join(tmpdir(), "desk-pi-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("find looks where each tool keeps sessions, and honours pi's environment variables", () => {
  expect(piReader.find("/nowhere", { PI_CODING_AGENT_DIR: piAgent })).toEqual({ path: join(piAgent, "sessions"), count: 1 });
  expect(piReader.find("/nowhere", { PI_CODING_AGENT_SESSION_DIR: join(piAgent, "sessions") })?.count).toBe(1);
  expect(piReader.find("/nowhere", {})).toBeUndefined();
  expect(ohMyPiReader.find("/nowhere", {})).toBeUndefined();
});

test("a pi chat is the walk from the last entry, with the branch left out and the compaction as a note", async () => {
  const { chats, problems } = await readAll(piReader, join(piAgent, "sessions"));
  expect(chats).toHaveLength(1);
  const chat = chats[0]!;
  expect(chat).toMatchObject({ source: "pi", id: "pi-0001", title: "Listing files", cwd: "/work/demo", model: "model-p", createdAt: "2026-03-02T09:00:00.000Z", updatedAt: "2026-03-02T09:00:12.000Z" });

  const shape = chat.items.map((item) => (item.kind === "message" ? `${item.role}:${item.text.slice(0, 7)}` : item.kind === "call" ? `call:${item.name}` : `result:${item.call}:${item.status}`));
  expect(shape).toEqual(["user:List th", "assistant:Running", "call:bash", "result:tc1:completed", "call:bash", "result:bash-a4:error", "system:Earlier", "user:Look at", "assistant:A tiny "]);
  expect(chat.items[1]).toMatchObject({ thinking: "Use ls.", model: "model-p" });
  expect(chat.items[2]).toMatchObject({ id: "tc1", input: '{"command":"ls"}' });
  expect(chat.items[3]).toMatchObject({ output: "a.txt\nb.txt" });
  expect(chat.items[7]).toMatchObject({ files: [{ mime: "image/png", from: { base64: "iVBORw0KGgo=" } }] });
  expect(chat.skipped).toEqual({ branch: 1, model_change: 1, thinking_level_change: 1 });
  expect(problems).toEqual([expect.objectContaining({ problem: "line is not valid JSON", line: 14 })]);
});

test("an oh-my-pi chat skips the title line, takes the header's title, and points an image at its blob", async () => {
  const { chats, problems } = await readAll(ohMyPiReader, join(ompAgent, "sessions"));
  expect(problems).toEqual([]);
  const chat = chats[0]!;
  const blob = join(ompAgent, "blobs", "79ef31ac2846673973481d578566d85d6931726b76857726b4ba341e7a0f2b74");
  expect(chat).toMatchObject({ source: "oh-my-pi", id: "omp-0001", title: "Blob chat", model: "model-o" });
  expect(chat.items[0]).toMatchObject({ role: "user", text: "Describe the picture", files: [{ mime: "image/png", from: { path: blob } }] });
  expect(readFileSync(blob).length).toBeGreaterThan(0);
  expect(chat.skipped).toEqual({ "fileMention message": 1 });
});

test("a gzipped session, and one file by its path, read like the plain one", async () => {
  const copy = join(scratch, "agent");
  cpSync(ompAgent, copy, { recursive: true });
  const plain = join(copy, "sessions", "-work-demo", "2026-04-01T10-00-00-000Z_omp-0001.jsonl");
  writeFileSync(`${plain}.gz`, gzipSync(readFileSync(plain)));
  rmSync(plain);
  const fromFolder = await readAll(ohMyPiReader, join(copy, "sessions"));
  const fromFile = await readAll(ohMyPiReader, `${plain}.gz`);
  expect(fromFolder.chats).toEqual(fromFile.chats);
  expect(fromFile.chats[0]!.items[0]).toMatchObject({ files: [{ from: { path: expect.stringContaining(join("agent", "blobs")) } }] });
});

test("a file with no header is a problem, not a chat", async () => {
  const file = join(scratch, "headless.jsonl");
  writeFileSync(file, '{"type":"message","id":"x","parentId":null,"message":{"role":"user","content":"hi"}}\n');
  expect(await readAll(piReader, file)).toEqual({ chats: [], problems: [{ problem: "no session header, so this is not a pi session", file }] });
});
