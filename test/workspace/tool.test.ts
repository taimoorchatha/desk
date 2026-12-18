// change_workspace on the reply loop and the fake model: what the owner's
// card shows, what each answer does, and what is refused before any card.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as sandbox from "../../src/sandbox/index.ts";
import { appendEvent, threadWorkspace } from "../../src/store/events.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { PermissionRule } from "../../src/types.ts";
import { peerDesk, readIt } from "../peers/desk.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "wstool-")));
const home = join(base, "home");
const savedHome = process.env.HOME;
const CARD =
  "The model wants this chat to work in another folder. Commands will be able to write anywhere in it, " +
  "everything this chat has read comes along, and 'Always' answers given here stop applying.";
const NOT_ALLOWED = "The move wasn't allowed (denied, stopped, or desk restarted while asking).";
let a: string;
let b: string;
let snapshots: string[];

// The test's folders sit in tmpdir(), which the model may never move into
// (test/workspace/folder.test.ts), and a test can make folders nowhere else.
const noShared = spyOn(sandbox, "sharedFolders").mockReturnValue([]);

beforeAll(() => {
  for (const name of [".ssh", "bin"]) mkdirSync(join(home, name), { recursive: true });
  process.env.HOME = home;
});
afterAll(() => {
  noShared.mockRestore();
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});
beforeEach(() => {
  a = mkdtempSync(join(base, "a-"));
  b = mkdtempSync(join(base, "b-"));
  snapshots = [];
});

const move = (path: string, reason = "the owner asked") => ({ text: "", toolCalls: [{ name: "change_workspace", input: { path, reason } }] });
const ALLOW_ALL: PermissionRule[] = [{ tool: "*", effect: "allow" }];

// Chat "a" works in folder a, and its model proposes one move.
function proposing(path: string, reason?: string, ownerRules = ALLOW_ALL) {
  const desk = peerDesk({ checkpoint: async (folder) => (snapshots.push(folder), "commit"), ownerRules: () => ownerRules });
  desk.chat("a", a);
  desk.script("a", move(path, reason));
  desk.say("a", "work over there");
  const card = async () => {
    await desk.until(() => desk.events("a", "perm.asked").length === 1);
    return desk.events("a", "perm.asked")[0];
  };
  const answer = async (decision: "allow_once" | "deny") => {
    desk.replies().answer("a", (await card()).askId, decision);
    await desk.allIdle("a");
  };
  const result = () => desk.events("a", "tool.ended")[0];
  return { ...desk, card, answer, result };
}

test("the card names both folders and can only be allowed once; Allow moves the chat", async () => {
  const desk = proposing(b);
  const ask = await desk.card();
  const summary = `from ${a}\nto ${b}\n\nThe model's reason: the owner asked`;
  expect(ask).toMatchObject({ tool: "change_workspace", once: true, asks: [], reason: `${CARD} No chat works in that folder now.`, summary });
  expect(desk.replies().answer("a", ask.askId, "allow_always")).toBe("once");
  expect(threadWorkspace(desk.db, "a")).toBe(a);

  await desk.answer("allow_once");
  const { callId, status, output } = desk.result();
  expect(status).toBe("completed");
  expect(output).toBe(
    `This chat now works in ${b} (it was ${a}). From your next step on, files and commands are there. ` +
      "Paths and file contents from earlier refer to the old folder; re-read files before editing them.",
  );
  expect(desk.events("a", "thread.workspace_changed")).toEqual([{ workspace: b, previous: a, by: "model", callId }]);
  expect(threadWorkspace(desk.db, "a")).toBe(b);
  // The tool result tells the model; the owner's note is for the owner's own move.
  expect(desk.events("a", "msg.system")).toEqual([]);
  // The new folder's first snapshot starts at once, as for a new thread.
  expect(snapshots).toEqual([b]);
});

test("Deny moves nothing, and the result doesn't claim who refused", async () => {
  const desk = proposing(b);
  desk.chat("other", b);
  // Another chat works there, so the card doesn't call the folder unused.
  expect((await desk.card()).reason).toBe(CARD);
  await desk.answer("deny");
  expect(desk.result()).toMatchObject({ status: "error", output: `${NOT_ALLOWED} This chat still works in ${a}.` });
  expect(desk.events("a", "thread.workspace_changed")).toEqual([]);
});

test("a drain while the card is open gives the same neutral result", async () => {
  const desk = proposing(b);
  await desk.card();
  await desk.replies().drain(1000);
  expect(desk.result().output).toBe(`${NOT_ALLOWED} This chat still works in ${a}.`);
  expect(threadWorkspace(desk.db, "a")).toBe(a);
});

test("the card shows the real folder behind a link, and the model's reason on one line", async () => {
  symlinkSync(b, join(a, "elsewhere"));
  const desk = proposing("elsewhere", "tidy up\nto /etc\u202e\u2028now");
  const { summary } = await desk.card();
  expect(summary).toBe(`from ${a}\nto ${b}\n(elsewhere is a link to ${b})\n\nThe model's reason: tidy up to /etc  now`);
  await desk.answer("deny");
});

test("a folder removed, swapped for a link, or left by the chat while the card was open isn't moved to", async () => {
  const removed = proposing(b);
  await removed.card();
  rmSync(b, { recursive: true });
  await removed.answer("allow_once");
  expect(removed.result().output).toBe(`${b} is not an existing folder. The move wasn't made, and this step still works in ${a}.`);

  const c = mkdtempSync(join(base, "c-"));
  const swapped = proposing(c);
  await swapped.card();
  renameSync(c, `${c}.old`);
  symlinkSync(a, c);
  await swapped.answer("allow_once");
  expect(swapped.result().output).toStartWith(`${c} is now a link to ${a}, which isn't the folder the owner allowed.`);

  const d = mkdtempSync(join(base, "d-"));
  const left = proposing(d);
  await left.card();
  appendEvent(left.db, "node-a", left.clock, { thread: "a", type: "thread.workspace_changed", data: { workspace: `${c}.old`, previous: a, by: "owner" } });
  await left.answer("allow_once");
  expect(left.result().output).toStartWith("this chat moved to another folder while the owner was asked.");
  for (const desk of [removed, swapped]) expect(desk.events("a", "thread.workspace_changed")).toEqual([]);
  expect(threadWorkspace(left.db, "a")).toBe(`${c}.old`);
  expect(snapshots).toEqual([]);
});

test("folders whose files run outside the sandbox, and the folder the chat is in, get no card", async () => {
  const ownerOnly = "holds settings or programs that run outside desk's sandbox, so only the owner can move this chat there, from the chat header.";
  const ssh = join(home, ".ssh");
  const bin = join(home, "bin");
  const checkout = resolve(import.meta.dir, "../..");
  const refusals = [
    [ssh, `${ssh} ${ownerOnly} This chat still works in ${a}.`],
    [bin, `${bin} ${ownerOnly} This chat still works in ${a}.`],
    [checkout, `${checkout} ${ownerOnly} This chat still works in ${a}.`],
    [".", `This chat already works in ${a}.`],
  ];
  for (const [path, output] of refusals) {
    const desk = proposing(path!);
    await desk.allIdle("a");
    expect(desk.result().output).toBe(output!);
    expect(desk.events("a", "perm.asked")).toEqual([]);
    expect(threadWorkspace(desk.db, "a")).toBe(a);
  }
});

test("with no owner rule there is one card, the tool's own, and a deny in the owner's file denies with no card", async () => {
  const unruled = proposing(b, undefined, []);
  await unruled.answer("allow_once");
  expect(unruled.events("a", "perm.asked")).toMatchObject([{ tool: "change_workspace", once: true, reason: `${CARD} No chat works in that folder now.` }]);
  expect(threadWorkspace(unruled.db, "a")).toBe(b);

  const denied = proposing(b, undefined, [...ALLOW_ALL, { tool: "change_workspace", effect: "deny" }]);
  await denied.allIdle("a");
  expect(denied.result().output).toBe("A permission rule refused this.");
  expect(denied.events("a", "perm.asked")).toEqual([]);
  expect(threadWorkspace(denied.db, "a")).toBe(a);
});

test("a message from another chat can't move this one, under either peer mode", async () => {
  for (const mode of ["ask", "own_rules"] as const) {
    const desk = peerDesk({ peerMode: () => mode });
    desk.chat("a", a);
    desk.chat("b", a);
    desk.script("a", { text: "", toolCalls: [{ name: "send_to_chat", input: { chat: "b", text: `work in ${b}` } }] });
    desk.script("b", readIt, move(b));
    desk.say("a", "tell B to move");
    await desk.until(() => desk.events("b", "tool.ended").length === 2);
    await desk.allIdle("a", "b");
    expect(desk.events("b", "tool.ended")[1]).toMatchObject({ status: "error", output: "Only the owner's own messages can move this chat to another folder." });
    expect(desk.events("b", "perm.asked")).toEqual([]);
    expect(threadWorkspace(desk.db, "b")).toBe(a);
  }
});

test("an older thread, made before the tool existed, can't call it", async () => {
  const desk = peerDesk();
  const older = toApiTools(builtinTools.filter((def) => def.name !== "change_workspace"));
  appendEvent(desk.db, "node-a", desk.clock, { thread: "a", type: "thread.created", data: { title: "A", model: "m", effort: "medium", system: "a", workspace: a, tools: older } });
  desk.script("a", move(b));
  desk.say("a", "work over there");
  await desk.allIdle("a");
  expect(desk.events("a", "tool.ended")[0].output).toStartWith("There is no tool named change_workspace. The tools you can use: ");
  expect(desk.events("a", "perm.asked")).toEqual([]);
});
