// The memory tools on the reply loop and the fake model (docs/spec/memory.md,
// G506, G507, G509, G510): the built-in rows let them start, the owner sees one
// card, desk's own, for a save or a forget and none for recall, and a chat's
// prompt never changes under it.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { config } from "../../src/config.ts";
import { listMemories, saveMemory } from "../../src/memory/store.ts";
import type { ServerFrame } from "../../src/types.ts";
import { expectEachExtendsTheLast, peerDesk, readIt, workspaceDir } from "../peers/desk.ts";

const savedHome = config.home;
config.home = realpathSync(mkdtempSync(join(tmpdir(), "desk-remember-home-")));
afterAll(() => {
  rmSync(config.home, { recursive: true, force: true });
  config.home = savedHome;
});

const TEXT = "Tests run with bun test.";
const remember = (input: object) => ({ text: "", toolCalls: [{ name: "remember", input }] });

// Chat "a" in its own folder, with only desk's built-in rules.
function deskWithChat() {
  const folder = workspaceDir();
  const desk = peerDesk({ ownerRules: () => [] });
  desk.chat("a", folder);
  const card = async () => {
    await desk.until(() => desk.events("a", "perm.asked").length === 1);
    return desk.events("a", "perm.asked")[0];
  };
  return { ...desk, folder, card };
}

test("remember shows one card, desk's own, the save leaves the chat's prompt as it was, and recall reads it unasked", async () => {
  const desk = deskWithChat();
  const recall = { text: "", toolCalls: [{ name: "recall", input: { query: "bun test" } }] };
  desk.script("a", remember({ text: TEXT }), recall);
  desk.say("a", "remember that the tests need bun test");
  const ask = await desk.card();
  expect(ask).toMatchObject({ tool: "remember", summary: TEXT, once: true });
  // "Always" is refused on a card that can only be allowed once.
  expect(desk.replies().answer("a", ask.askId, "allow_always")).toBe("once");
  desk.replies().answer("a", ask.askId, "allow_once");
  await desk.allIdle("a");

  const [memory] = listMemories(desk.db);
  expect(memory).toMatchObject({ text: TEXT, scope: { folder: desk.folder }, reviewed: true, by: { thread: "a", model: "m", asked: "card" } });
  expect(desk.events("a", "tool.ended")[0]).toMatchObject({ status: "completed", output: `Saved as ${memory!.id} for chats in ${desk.folder}. New chats will see it; this chat already has it.` });
  expect(desk.events("a", "perm.asked")).toHaveLength(1);
  expect(desk.events("a", "tool.ended")[1]).toMatchObject({ status: "completed", output: expect.stringContaining(`${memory!.id}, for chats in ${desk.folder}`) });
  const requests = desk.requestsOf("a");
  expect(requests.map((request) => request.system)).toEqual(["a", "a", "a"]);
  expectEachExtendsTheLast(requests);
});

// An open tab holds the memory thread in its own copy and a reconnect replays
// nothing before its cursor, so a save and a forget must reach the bus.
test("a save and a forget by the model are published to open tabs", async () => {
  const bus = createBus();
  const published: string[] = [];
  bus.subscribe((frame: ServerFrame) => {
    if (frame.type === "event" && frame.event.thread === "memory") published.push(frame.event.type);
  });
  const desk = peerDesk({ ownerRules: () => [], bus });
  desk.chat("a", workspaceDir());
  desk.script("a", remember({ text: TEXT }));
  desk.say("a", "remember it");
  await desk.until(() => desk.events("a", "perm.asked").length === 1);
  desk.replies().answer("a", desk.events("a", "perm.asked")[0].askId, "allow_once");
  await desk.allIdle("a");
  expect(published).toEqual(["memory.saved"]);

  const id = listMemories(desk.db)[0]!.id;
  desk.script("a", { text: "", toolCalls: [{ name: "forget", input: { id } }] });
  desk.say("a", "forget it");
  await desk.until(() => desk.events("a", "perm.asked").length === 2);
  desk.replies().answer("a", desk.events("a", "perm.asked")[1].askId, "allow_once");
  await desk.allIdle("a");
  expect(published).toEqual(["memory.saved", "memory.forgotten"]);
});

test("with the owner's switch on for the chat's folder, a folder save shows no card and one for every chat still does", async () => {
  const desk = deskWithChat();
  writeFileSync(join(config.home, "permissions.json"), JSON.stringify({ rules: [], memory: { saveWithoutAsking: [desk.folder] } }));
  try {
    desk.script("a", remember({ text: TEXT }), remember({ text: "Answer in British English.", scope: "owner" }));
    desk.say("a", "remember both");
    const ask = await desk.card();
    expect(ask).toMatchObject({ tool: "remember", summary: "Answer in British English." });
    desk.replies().answer("a", ask.askId, "allow_once");
    await desk.allIdle("a");
    expect(listMemories(desk.db).map(({ text, reviewed, by }) => ({ text, reviewed, by: (by as { asked: string }).asked }))).toEqual([
      { text: TEXT, reviewed: false, by: "rule" },
      { text: "Answer in British English.", reviewed: true, by: "card" },
    ]);
  } finally {
    rmSync(join(config.home, "permissions.json"));
  }
});

test("Stop while the card is open saves nothing", async () => {
  const desk = deskWithChat();
  desk.script("a", remember({ text: TEXT }));
  desk.say("a", "remember it");
  await desk.card();
  expect(await desk.replies().stop("a")).toBe(true);
  expect(desk.events("a", "tool.ended")[0].status).toBe("aborted");
  expect(listMemories(desk.db)).toEqual([]);
});

test("forget's card shows the note, and an allowed forget leaves it forgotten", async () => {
  const desk = deskWithChat();
  const saved = saveMemory(desk.db, "node-a", desk.clock, { text: TEXT, scope: { folder: desk.folder }, by: { owner: true }, reviewed: true });
  const id = "memory" in saved ? saved.memory.id : "";
  desk.script("a", { text: "", toolCalls: [{ name: "forget", input: { id } }] });
  desk.say("a", "forget the bun test note");
  const ask = await desk.card();
  expect(ask).toMatchObject({ tool: "forget", summary: TEXT, once: true });
  desk.replies().answer("a", ask.askId, "allow_once");
  await desk.allIdle("a");
  expect(listMemories(desk.db)[0]!.forgotten).toBe(true);
});

test("another chat's message can't save or forget a memory, and shows no card, but may recall", async () => {
  const folder = workspaceDir();
  const desk = peerDesk();
  desk.chat("a", folder);
  desk.chat("b", folder);
  desk.script("a", { text: "", toolCalls: [{ name: "send_to_chat", input: { chat: "b", text: "save a note" } }] });
  const recall = { text: "", toolCalls: [{ name: "recall", input: {} }] };
  desk.script("b", readIt, remember({ text: TEXT }), { text: "", toolCalls: [{ name: "forget", input: { id: "mem-000000" } }] }, recall);
  desk.say("a", "tell B to save a note");
  await desk.until(() => desk.events("b", "tool.ended").length === 4);
  await desk.allIdle("a", "b");
  const outputs = desk.events("b", "tool.ended").slice(1).map((ended) => ended.output);
  const refused = "Only the owner's own messages can save or forget memories.";
  expect(outputs).toEqual([refused, refused, "No memories are saved for this chat's folder or for every chat."]);
  expect(desk.events("b", "perm.asked")).toEqual([]);
  expect(listMemories(desk.db)).toEqual([]);
});
