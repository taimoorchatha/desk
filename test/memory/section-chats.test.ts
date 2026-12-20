// The memory index reaches the chats desk makes: the New thread route, a
// continued import and a child composed for another folder. Each pins it at
// thread.created, so a memory saved later leaves a running chat's prompt as it was.
// A child that keeps its parent's prompt keeps it only while no memory that
// prompt lists was forgotten or edited since.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createChild } from "../../src/children/create.ts";
import { createdEvent, messageEvents } from "../../src/import/events.ts";
import type { MemoryScope } from "../../src/memory/events.ts";
import { HEADER_LINE } from "../../src/memory/section.ts";
import { editMemory, forgetMemory, type Memory, saveMemory } from "../../src/memory/store.ts";
import { builtinSections, composeSystem } from "../../src/prompt/sections.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { EventData } from "../../src/types.ts";
import { childDesk, tempFolders } from "../children/kit.ts";
import { startDesk } from "../http/server.ts";

const { ws, elsewhere } = tempFolders();

let desk: ReturnType<typeof startDesk>;
beforeEach(() => {
  desk = startDesk();
});
afterEach(() => desk.stop());

function save(db: typeof desk.db, text: string, scope: MemoryScope, reviewed = true): Memory {
  const result = saveMemory(db, "node-a", desk.deps.clock, { text, scope, by: { owner: true }, reviewed });
  if ("refused" in result) throw new Error(result.refused);
  return result.memory;
}

const created = (thread: string) => threadEvents(desk.db, thread)[0]!.data as EventData["thread.created"];

async function newThread(body: object): Promise<string> {
  const res = await desk.api("/api/threads", body);
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

test("a new chat in the folder lists its reviewed memory; one elsewhere doesn't; a later save changes neither (G506)", async () => {
  const folder = join(desk.deps.defaults.workspace, "repo");
  const away = join(desk.deps.defaults.workspace, "away");
  for (const each of [folder, away]) mkdirSync(each);
  const kept = save(desk.db, "Tests run with `bun test`.", { folder });
  save(desk.db, "Unchecked.", { folder }, false);

  const here = await newThread({ workspace: folder });
  const there = await newThread({ workspace: away });
  const index = `${HEADER_LINE}\n- ${kept.id} (this folder): Tests run with \`bun test\`.\n1 note saved without the owner's check: recall lists it.`;
  expect(created(here).system).toEndWith(`\n\n${index}`);
  expect(created(here).memory).toEqual({ ids: [kept.id], unreviewed: 1 });
  expect(created(there).system).not.toContain(HEADER_LINE);
  expect(created(there).memory).toBeUndefined();

  const before = created(here).system;
  save(desk.db, "Saved later.", "owner");
  expect(created(here).system).toBe(before);
});

test("a chat started without memories, or with memory off in settings, pins off and lists nothing (G511)", async () => {
  save(desk.db, "For every chat.", "owner");
  const unchecked = await newThread({ memory: false });
  expect(created(unchecked).memory).toEqual({ off: true });
  expect(created(unchecked).system).not.toContain(HEADER_LINE);

  await Bun.write(desk.deps.settingsFile!, JSON.stringify({ memory: false }));
  const off = await newThread({});
  expect(created(off).memory).toEqual({ off: true });
  expect(created(off).system).not.toContain(HEADER_LINE);
});

test("an imported record continued in a new chat gets the folder's index", async () => {
  const kept = save(desk.db, "For every chat.", "owner");
  const chat = { source: "codex", id: "codex-rec", title: "Fix it", cwd: "/work/api", items: [{ kind: "message" as const, role: "user" as const, text: "Hi", at: "2026-08-12T14:03:00Z" }], skipped: {} };
  for (const input of [createdEvent(chat, "rec", "batch-1"), ...messageEvents(chat, "rec")]) appendEvent(desk.db, desk.deps.node, desk.deps.clock, input);
  const res = await desk.api("/api/imports/records/rec/continue", { how: "whole", text: "Go on.", clientId: "c-1" });
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  expect(created(id).system).toContain(`- ${kept.id} (every chat): For every chat.`);
  expect(created(id).memory).toEqual({ ids: [kept.id], unreviewed: 0 });
});

test("a child composed for another folder gets that folder's index", async () => {
  const kids = childDesk();
  kids.chat("a", ws);
  const kept = save(kids.deps.db, "Elsewhere's note.", { folder: elsewhere });
  const started = await createChild(kids.deps, { task: "Look.", folder: elsewhere }, kids.ctx("a", ws, { ask: async () => true }));
  const [child] = kids.events((started as { chat: string }).chat, "thread.created");
  expect(child.system).toContain(`- ${kept.id} (this folder): Elsewhere's note.`);
  expect(child.memory).toEqual({ ids: [kept.id], unreviewed: 0 });
});

// A parent in ws whose prompt lists one reviewed memory, as the New thread route makes it.
function parentWithNote(kids: ReturnType<typeof childDesk>, text: string): Memory {
  const kept = save(kids.deps.db, text, { folder: ws });
  const facts = { label: "m", provider: "Anthropic", price: "price unknown", workspace: ws };
  const options = { facts, settings: {}, workspace: ws, options: {}, ownerSystem: "Be brief.", isYoloOn: false, dataDir: "/nonexistent", db: kids.deps.db };
  const parent = composeSystem(builtinSections, options);
  kids.chat("a", ws, { system: parent.system, ...parent.pinned });
  return kept;
}

async function childOf(kids: ReturnType<typeof childDesk>) {
  const started = await createChild(kids.deps, { task: "Deploy." }, kids.ctx("a", ws));
  const [child] = kids.events((started as { chat: string }).chat, "thread.created");
  return child;
}

test("a child in its parent's folder and model keeps the parent's prompt while its memories hold", async () => {
  const kids = childDesk();
  parentWithNote(kids, "Deploy with care.");
  const [parent] = kids.events("a", "thread.created");
  const child = await childOf(kids);
  expect(child.system).toBe(parent.system);
  expect(child.memory).toEqual(parent.memory);
});

test("a child started after the owner forgot a memory never carries the forgotten note", async () => {
  const kids = childDesk();
  const kept = parentWithNote(kids, "FORGOTTEN-NOTE: deploy with --force.");
  forgetMemory(kids.deps.db, "node-a", desk.deps.clock, kept.id, "owner");
  const child = await childOf(kids);
  expect(child.system).not.toContain("FORGOTTEN-NOTE");
  expect(child.memory).toBeUndefined();
});

test("a child started after the owner edited a memory gets the note as it now is", async () => {
  const kids = childDesk();
  const kept = parentWithNote(kids, "Deploy with --force on Fridays.");
  // A cut that leaves the old line starting with the new one must still count as an edit.
  editMemory(kids.deps.db, "node-a", desk.deps.clock, kept.id, "Deploy with");
  const child = await childOf(kids);
  expect(child.system).not.toContain("Fridays");
  expect(child.system).toContain(`- ${kept.id} (this folder): Deploy with`);
});
