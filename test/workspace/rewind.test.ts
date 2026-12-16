// Rewind after a move: a checkpoint is of the folder its step ran in, so
// rewinding one restores that folder's files and leaves the chat where it is.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot } from "../../src/checkpoints/git.ts";
import { appendEvent, threadEvents, threadWorkspace } from "../../src/store/events.ts";
import { startDesk } from "../http/server.ts";

// Checkpoint git runs in the sandbox, which looks at HOME; a temp one stands in.
const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-wsrewind-home-")));
});
afterAll(() => {
  process.env.HOME = savedHome;
});

let desk: ReturnType<typeof startDesk>;
afterEach(() => desk.stop());

test("rewinding a checkpoint from an earlier folder restores that folder only, says so, and can be undone there", async () => {
  desk = startDesk();
  const old = desk.deps.defaults.workspace;
  const next = realpathSync(mkdtempSync(join(tmpdir(), "desk-wsrewind-")));
  const { id: thread } = (await (await desk.api("/api/threads", {})).json()) as { id: string };
  const read = (folder: string) => readFileSync(join(folder, "a.txt"), "utf8");

  // A step edits a.txt in the old folder; then the owner moves the chat and it writes its own a.txt.
  writeFileSync(join(old, "a.txt"), "before\n");
  const commit = await snapshot(old, { storeRoot: desk.storeRoot });
  const data = { executionId: "e1", step: 3, commit, workspace: old };
  const checkpoint = appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type: "checkpoint.created", data });
  writeFileSync(join(old, "a.txt"), "after\n");
  expect((await desk.api(`/api/threads/${thread}/workspace`, { path: next, from: old })).status).toBe(200);
  writeFileSync(join(next, "a.txt"), "the new folder's\n");

  const changes = await desk.api(`/api/threads/${thread}/checkpoints/${checkpoint.id}/changes`);
  expect(await changes.json()).toEqual({ files: ["a.txt"], workspace: old, current: false });
  const rewind = (checkpointEventId: string) => desk.api(`/api/threads/${thread}/rewind`, { checkpointEventId, files: ["a.txt"] });
  expect((await rewind(checkpoint.id)).status).toBe(200);
  expect([read(old), read(next)]).toEqual(["before\n", "the new folder's\n"]);
  expect(threadWorkspace(desk.db, thread)).toBe(next);

  const [restored, note] = threadEvents(desk.db, thread).slice(-2);
  expect(restored!.data).toEqual({ checkpointEventId: checkpoint.id, files: ["a.txt"], commitBefore: expect.any(String), workspace: old });
  const text =
    "The owner rewound files in this chat's earlier workspace folder to before step 3; 1 file was restored. " +
    "This chat still works in its current folder. Re-read files before editing them.";
  expect(note!.data).toEqual({ text });

  // Undoing the rewind is a rewind to it: the same folder, not the one the chat works in now.
  const undo = await desk.api(`/api/threads/${thread}/checkpoints/${restored!.id}/changes`);
  expect(await undo.json()).toEqual({ files: ["a.txt"], workspace: old, current: false });
  expect((await rewind(restored!.id)).status).toBe(200);
  expect([read(old), read(next)]).toEqual(["after\n", "the new folder's\n"]);
});
