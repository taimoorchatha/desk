// The timeline's YOLO notices and the list of files changed while it was on (docs/spec/yolo.md, YD3).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { YoloNotice } from "../../src/web/packages/yolo/notices.tsx";
import { runsCodeFirst } from "../../src/web/packages/yolo/runs-code.ts";
import { desk, fakeDesk, mount, on, restoreFetch, thread } from "./yolo-mount.tsx";

beforeEach(fakeDesk);
afterEach(restoreFetch);

// The notice of the chat's last perm.mode_changed event.
async function noticeOf(chat: ReturnType<typeof thread>) {
  const event = chat.store.get().events.get("t1")!.findLast((each) => each.type === "perm.mode_changed")!;
  return mount(chat.store, <YoloNotice event={event} events={chat.store.get().events.get("t1")!} store={chat.store} />);
}

const assistant = (input: number) => ["msg.assistant", { content: [], usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 } }] as [string, unknown];
const checkpoint = ["checkpoint.created", { executionId: "x1", step: 1, commit: "abc" }] as [string, unknown];

test("turning on says the network, the scope and the cap", async () => {
  let ui = await noticeOf(thread(on("yolo")));
  expect(ui.text()).toBe("YOLO on, network off, until closed · cap 2.0M tokens. By you.");
  await ui.unmount();
  ui = await noticeOf(thread(on("yolo_network", { pinned: true, capTokens: 500_000 })));
  expect(ui.text()).toBe("YOLO on, network on, pinned · cap 500k tokens. By you.");
  await ui.unmount();
});

test("each way YOLO ends has its own words", async () => {
  const ended = async (by: string, ...between: [string, unknown][]) => {
    const extra = by === "closed" ? { minutes: 10 } : {};
    const ui = await noticeOf(thread(on("yolo"), ...between, ["perm.mode_changed", { mode: "default", by, ...extra }]));
    const text = ui.text();
    await ui.unmount();
    return text;
  };
  expect(await ended("owner")).toBe("YOLO off. By you.");
  expect(await ended("closed")).toBe("YOLO off: the chat was closed for 10 minutes.");
  expect(await ended("cap", assistant(2_030_000))).toBe("YOLO off: the spending cap was reached (2.03M of 2.0M tokens).");
  expect(await ended("disk")).toBe("YOLO off: the disk is running low.");
  expect(await ended("moved")).toBe("YOLO off: this chat moved to another folder.");
});

test("the closed notice keeps the grace period it waited, whatever the setting says now", async () => {
  desk.yolo.offAfterClosedMinutes = 30;
  const closedAfter = async (minutes?: number) => {
    const ui = await noticeOf(thread(on("yolo"), ["perm.mode_changed", { mode: "default", by: "closed", minutes }]));
    const text = ui.text();
    await ui.unmount();
    return text;
  };
  expect(await closedAfter(1)).toBe("YOLO off: the chat was closed for 1 minute.");
  expect(await closedAfter()).toBe("YOLO off: the chat was closed.");
});

test("a notice that turns YOLO off lists the files changed since the session's first checkpoint, runs-code files first", async () => {
  desk.changes.files = ["notes.md", ".husky/pre-commit", "src/a.ts", "package.json"];
  const ui = await noticeOf(thread(on("yolo"), checkpoint, ["perm.mode_changed", { mode: "default", by: "owner" }]));
  await ui.click("Show files changed while YOLO was on");
  expect(ui.text()).toContain("4 files changed while YOLO was on:");
  expect(ui.text()).toContain(".husky/pre-commit runs codepackage.json runs codenotes.mdsrc/a.ts");
  await ui.unmount();
});

test("with no checkpoint in the session there is no list to open", async () => {
  const ui = await noticeOf(thread(on("yolo"), ["perm.mode_changed", { mode: "default", by: "owner" }]));
  expect(ui.has("Show files changed while YOLO was on")).toBe(false);
  await ui.unmount();
});

test("files that run code come before the others, each group in its own order", () => {
  expect(runsCodeFirst(["b.md", "scripts/x.sh", "a.md", ".github/workflows/ci.yml", "web/package.json"])).toEqual(["scripts/x.sh", ".github/workflows/ci.yml", "web/package.json", "b.md", "a.md"]);
});
