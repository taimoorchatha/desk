// "Rewind files to before YOLO" on the notice that turns YOLO on (docs/spec/yolo.md, YD3).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { YoloNotice } from "../../src/web/packages/yolo/notices.tsx";
import { desk, fakeDesk, mount, on, restoreFetch, thread } from "./yolo-mount.tsx";

beforeEach(fakeDesk);
afterEach(restoreFetch);

const checkpoint = (commit: string) => ["checkpoint.created", { executionId: "x1", step: 1, commit }] as [string, unknown];
const off = ["perm.mode_changed", { mode: "default", by: "owner" }] as [string, unknown];

// The notice of the chat's nth perm.mode_changed event.
async function noticeNumber(chat: ReturnType<typeof thread>, nth: number) {
  const events = chat.store.get().events.get("t1")!;
  const event = events.filter((each) => each.type === "perm.mode_changed")[nth]!;
  return mount(chat.store, <YoloNotice event={event} events={events} store={chat.store} />);
}

const checkpointId = (chat: ReturnType<typeof thread>, commit: string) =>
  chat.store.get().events.get("t1")!.find((event) => event.type === "checkpoint.created" && (event.data as any).commit === commit)!.id;

test("the action is absent until the session has a checkpoint", async () => {
  const ui = await noticeNumber(thread(on("yolo")), 0);
  expect(ui.has("Rewind files to before YOLO")).toBe(false);
  await ui.unmount();
});

test("it uses the first checkpoint of its own session, not an earlier or later session's", async () => {
  const chat = thread(checkpoint("before"), on("yolo"), checkpoint("first"), checkpoint("second"), off, on("yolo_network"), checkpoint("next"));
  desk.changes.files = ["src/a.ts"];
  let ui = await noticeNumber(chat, 0);
  await ui.click("Rewind files to before YOLO");
  await ui.click("Rewind");
  expect(desk.posted).toEqual([{ url: "/api/threads/t1/rewind", body: { checkpointEventId: checkpointId(chat, "first"), files: ["src/a.ts"] } }]);
  await ui.unmount();

  ui = await noticeNumber(chat, 2);
  await ui.click("Rewind files to before YOLO");
  await ui.click("Rewind");
  expect(desk.posted[1]!.body.checkpointEventId).toBe(checkpointId(chat, "next"));
  await ui.unmount();
});

test("a session with no checkpoint of its own offers nothing, even if a later session has one", async () => {
  const ui = await noticeNumber(thread(on("yolo"), off, on("yolo"), checkpoint("later")), 0);
  expect(ui.has("Rewind files to before YOLO")).toBe(false);
  await ui.unmount();
});

test("the confirm lists the files and what rewind can't undo; Cancel changes nothing", async () => {
  desk.changes.files = ["src/a.ts", "notes.md"];
  const ui = await noticeNumber(thread(on("yolo"), checkpoint("first")), 0);
  await ui.click("Rewind files to before YOLO");
  expect(ui.text()).toContain("src/a.tsnotes.md");
  expect(ui.text()).toContain(".env files, and folders a build or install makes again, such as node_modules, dist, build, target and venv");
  expect(ui.text()).toContain("anything sent over the network");
  await ui.click("Cancel");
  expect(desk.posted).toEqual([]);
  expect(ui.has("Rewind files to before YOLO")).toBe(true);
  await ui.unmount();
});

test("switching modes or pinning inside a session is not a place to rewind from", async () => {
  const ui = await noticeNumber(thread(on("yolo"), checkpoint("first"), on("yolo_network", { pinned: true })), 1);
  expect(ui.has("Rewind files to before YOLO")).toBe(false);
  await ui.unmount();
});

test("after the chat moved folders, the confirm and the list name the folder the files are in", async () => {
  desk.changes = { files: ["src/a.ts"], workspace: "/home/me/old-folder", current: false };
  const moved = "These files are in /home/me/old-folder, which this chat no longer works in.";
  let ui = await noticeNumber(thread(on("yolo"), checkpoint("first")), 0);
  await ui.click("Rewind files to before YOLO");
  expect(ui.text()).toContain(moved);
  await ui.unmount();

  ui = await noticeNumber(thread(on("yolo"), checkpoint("first"), off), 1);
  await ui.click("Show files changed while YOLO was on");
  expect(ui.text()).toContain(moved);
  await ui.unmount();

  desk.changes.current = true;
  ui = await noticeNumber(thread(on("yolo"), checkpoint("first")), 0);
  await ui.click("Rewind files to before YOLO");
  expect(ui.text()).not.toContain("no longer works in");
  await ui.unmount();
});
