// The changes and rewind routes, on real checkpoints in a temp store.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot } from "../../src/checkpoints/git.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import { startDesk } from "./server.ts";

// Checkpoint git runs in the sandbox, which looks at HOME; a temp one stands in.
const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-rewind-home-")));
});
afterAll(() => {
  process.env.HOME = savedHome;
});

let desk: ReturnType<typeof startDesk>;
let thread: string;
let ws: string;

beforeEach(async () => {
  desk = startDesk();
  ws = desk.deps.defaults.workspace;
  const res = await desk.api("/api/threads", {});
  thread = ((await res.json()) as { id: string }).id;
});

afterEach(() => {
  desk.stop();
});

// The workspace as it was before step 3, then that step's changes.
async function checkpointThenChange() {
  writeFileSync(join(ws, "a.txt"), "before\n");
  const commit = await snapshot(ws, { storeRoot: desk.storeRoot });
  const data = { executionId: "e1", step: 3, commit };
  const checkpoint = appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type: "checkpoint.created", data });
  writeFileSync(join(ws, "a.txt"), "after\n");
  writeFileSync(join(ws, "new.txt"), "new\n");
  return checkpoint;
}

test("changes lists the files since a checkpoint, and rewind restores them with a note", async () => {
  const checkpoint = await checkpointThenChange();
  const changes = await desk.api(`/api/threads/${thread}/checkpoints/${checkpoint.id}/changes`);
  expect(await changes.json()).toEqual({ files: ["a.txt", "new.txt"], workspace: ws, current: true });
  const published: string[] = [];
  desk.bus.subscribe((frame) => frame.type === "event" && published.push(frame.event.type));
  const res = await desk.api(`/api/threads/${thread}/rewind`, { checkpointEventId: checkpoint.id, files: ["a.txt", "new.txt"] });
  expect(await res.json()).toEqual({ files: ["a.txt", "new.txt"] });
  expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("before\n");
  expect(existsSync(join(ws, "new.txt"))).toBe(false);
  expect(published).toEqual(["checkpoint.restored", "msg.system"]);
  const [restored, note] = threadEvents(desk.db, thread).slice(-2);
  expect(restored!.data).toEqual({ checkpointEventId: checkpoint.id, files: ["a.txt", "new.txt"], commitBefore: expect.any(String), workspace: ws });
  const text = "The owner rewound workspace files to before step 3; 2 files were restored. Re-read files before editing them.";
  expect(note!.data).toEqual({ text });
});

test("rewind is refused while a reply runs, and an unknown checkpoint is 404", async () => {
  const checkpoint = await checkpointThenChange();
  desk.running.add(thread);
  const busy = await desk.api(`/api/threads/${thread}/rewind`, { checkpointEventId: checkpoint.id, files: ["a.txt", "new.txt"] });
  expect(busy.status).toBe(409);
  expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("after\n");
  desk.running.delete(thread);
  expect((await desk.api(`/api/threads/${thread}/rewind`, { checkpointEventId: "nope", files: [] })).status).toBe(404);
  expect((await desk.api(`/api/threads/${thread}/checkpoints/nope/changes`)).status).toBe(404);
  expect((await desk.api(`/api/threads/${thread}/rewind`, {})).status).toBe(400);
  expect((await desk.api(`/api/threads/${thread}/rewind`, { checkpointEventId: checkpoint.id })).status).toBe(400);
  expect(threadEvents(desk.db, thread).some((event) => event.type === "checkpoint.restored")).toBe(false);
});

test("a rewind records the files it replaces, so rewinding to it brings them all back", async () => {
  const checkpoint = await checkpointThenChange();
  writeFileSync(join(ws, "report.md"), "the last step's work\n");
  const rewind = (checkpointEventId: string, files: string[]) => desk.api(`/api/threads/${thread}/rewind`, { checkpointEventId, files });
  expect((await rewind(checkpoint.id, ["a.txt", "new.txt", "report.md"])).status).toBe(200);
  expect(existsSync(join(ws, "report.md"))).toBe(false);

  const restored = threadEvents(desk.db, thread).find((event) => event.type === "checkpoint.restored")!;
  const changes = await desk.api(`/api/threads/${thread}/checkpoints/${restored.id}/changes`);
  expect(await changes.json()).toEqual({ files: ["a.txt", "new.txt", "report.md"], workspace: ws, current: true });
  expect(await (await rewind(restored.id, ["a.txt", "new.txt", "report.md"])).json()).toEqual({ files: ["a.txt", "new.txt", "report.md"] });
  expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("after\n");
  expect(readFileSync(join(ws, "report.md"), "utf8")).toBe("the last step's work\n");
  const note = threadEvents(desk.db, thread).at(-1)!.data as { text: string };
  expect(note.text).toBe("The owner rewound workspace files back to before an earlier rewind; 3 files were restored. Re-read files before editing them.");
  // About a dozen sandboxed git runs, which a loaded machine can make slow.
}, 30_000);

// The owner confirms a list; a file changed after it was shown must not be
// restored unseen, so the rewind stops and returns the list as it is now.
test("a rewind whose confirmed files are out of date changes nothing and returns the new list", async () => {
  const checkpoint = await checkpointThenChange();
  writeFileSync(join(ws, "later.txt"), "a later reply's work\n");
  const res = await desk.api(`/api/threads/${thread}/rewind`, { checkpointEventId: checkpoint.id, files: ["a.txt", "new.txt"] });
  expect(res.status).toBe(412);
  expect(await res.json()).toEqual({ files: ["a.txt", "later.txt", "new.txt"] });
  expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("after\n");
  expect(existsSync(join(ws, "later.txt"))).toBe(true);
  expect(threadEvents(desk.db, thread).some((event) => event.type === "checkpoint.restored")).toBe(false);
});
