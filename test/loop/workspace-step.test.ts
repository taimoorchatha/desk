// The model's own move and the step it happens in: the rest of that step
// isn't run, the next step works in the new folder, and a card left open by
// Stop or a restart moves nothing.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sandbox from "../../src/sandbox/index.ts";
import { threadWorkspace } from "../../src/store/events.ts";
import { expectEachExtendsTheLast, peerDesk } from "../peers/desk.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "wsstep-")));
const savedHome = process.env.HOME;
const NOT_RUN = "Not run: this chat moved to another folder earlier in this step. Call it again to run it in the new folder.";
let a: string;
let b: string;

// The test's folders sit in tmpdir(), which the model may never move into
// (test/workspace/folder.test.ts), and a test can make folders nowhere else.
const noShared = spyOn(sandbox, "sharedFolders").mockReturnValue([]);

beforeAll(() => {
  mkdirSync(join(base, "home"));
  process.env.HOME = join(base, "home");
});
afterAll(() => {
  noShared.mockRestore();
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});
beforeEach(() => {
  a = mkdtempSync(join(base, "a-"));
  b = mkdtempSync(join(base, "b-"));
  writeFileSync(join(a, "notes.txt"), "old folder\n");
});

const move = { name: "change_workspace", input: { path: "", reason: "the owner asked" } };
const read = { name: "read_file", input: { path: "notes.txt" } };
const write = { name: "write_file", input: { path: "hello.txt", content: "hi\n" } };

// Chat "a" in folder a; its model's first step holds the move and `rest`.
function moving(...rest: { name: string; input: object }[]) {
  const snapshots: string[] = [];
  const desk = peerDesk({ checkpoint: async (folder) => (snapshots.push(folder), `commit ${snapshots.length}`) });
  desk.chat("a", a);
  desk.script("a", { text: "", toolCalls: [{ ...move, input: { ...move.input, path: b } }, ...rest] });
  desk.say("a", "work in b and say hello there");
  const card = async () => {
    await desk.until(() => desk.events("a", "perm.asked").length === 1);
    return desk.events("a", "perm.asked")[0];
  };
  return { ...desk, card, snapshots };
}

test("calls after a move in the same step aren't run, and the next step works in the new folder", async () => {
  const desk = moving(read, write);
  desk.script("a", { text: "", toolCalls: [write] });
  desk.replies().answer("a", (await desk.card()).askId, "allow_once");
  await desk.allIdle("a");

  const started = desk.events("a", "tool.started").map((call) => call.callId);
  const ended = desk.events("a", "tool.ended");
  // Every tool_use keeps its one result.
  expect(ended.map((result) => result.callId)).toEqual(started);
  expect(ended.map((result) => result.status)).toEqual(["completed", "error", "error", "completed"]);
  expect(ended[1].output).toBe(NOT_RUN);
  expect(ended[2].output).toBe(NOT_RUN);
  // The write the model meant for the new folder didn't land in the old one.
  expect(existsSync(join(a, "hello.txt"))).toBe(false);
  expect(readFileSync(join(b, "hello.txt"), "utf8")).toBe("hi\n");

  // The moving step's checkpoint is of the folder it ran in; the next one's, of the new.
  const checkpoints = desk.events("a", "checkpoint.created").map(({ step, workspace }) => [step, workspace]);
  expect(checkpoints).toEqual([[1, a], [2, b]]);
  expect(desk.requestsOf("a")).toHaveLength(3);
  expectEachExtendsTheLast(desk.requestsOf("a"));
});

test("Stop while the card is open moves nothing", async () => {
  const desk = moving(write);
  const ask = await desk.card();
  expect(await desk.replies().stop("a")).toBe(true);
  expect(desk.events("a", "perm.answered")).toEqual([{ askId: ask.askId, decision: "cancelled" }]);
  expect(desk.events("a", "tool.ended").map((result) => result.status)).toEqual(["aborted", "aborted"]);
  expect(desk.events("a", "execution.ended")[0].outcome).toBe("stopped");
  // The owner's late click on the card changes nothing either.
  expect(desk.replies().answer("a", ask.askId, "allow_once")).toBe("closed");
  expect(desk.events("a", "thread.workspace_changed")).toEqual([]);
  expect(threadWorkspace(desk.db, "a")).toBe(a);
  expect(existsSync(join(b, "hello.txt"))).toBe(false);
});

test("after a restart with the card open, the ask is cancelled and the move isn't run again", async () => {
  const desk = moving();
  const ask = await desk.card();
  desk.restart();
  await desk.allIdle("a");
  expect(desk.events("a", "perm.answered")).toEqual([{ askId: ask.askId, decision: "cancelled" }]);
  expect(desk.events("a", "execution.ended").map((ended) => ended.outcome)).toEqual(["cut", "done"]);
  // The model is told the call ended and answers; nothing calls the tool for it.
  expect(desk.events("a", "tool.started")).toHaveLength(1);
  expect(desk.events("a", "tool.ended")[0]).toMatchObject({ status: "aborted", output: "desk restarted before this finished; it may or may not have taken effect" });
  expect(desk.replies().answer("a", ask.askId, "allow_once")).toBe("closed");
  expect(desk.events("a", "thread.workspace_changed")).toEqual([]);
  expect(threadWorkspace(desk.db, "a")).toBe(a);
});
