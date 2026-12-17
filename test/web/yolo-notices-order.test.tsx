// The notices get the thread in display order (Chat's Row), but "before YOLO"
// and "the session's first checkpoint" are stored-order questions. A message
// stored while a reply streams is shown after that step's tools, which moves it
// across the checkpoint the session began with. Real logs from the reply loop.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents, threadMode } from "../../src/store/events.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { StoredEvent, ToolDef } from "../../src/types.ts";
import { displayOrder } from "../../src/web/packages/chat-view/chat.tsx";
import { YoloNotice } from "../../src/web/packages/yolo/notices.tsx";
import { createStore } from "../../src/web/store.ts";
import { desk, fakeDesk, mount, restoreFetch } from "./yolo-mount.tsx";

beforeEach(fakeDesk);
afterEach(restoreFetch);

const tool: ToolDef = { name: "write_file", description: "w", inputSchema: { type: "object" }, parse: (input: unknown) => input, kind: "other", parallel: false, title: () => "w", run: async () => ({ output: "w" }) };

// Step 1 writes; while step 2 streams the owner sends a message and turns YOLO
// on with `cap`; the later steps write under YOLO and the reply ends.
async function logWith(delivery: "steer" | "queue", cap: number, endBy: string, steps = 2): Promise<{ log: StoredEvent[]; spent: number }> {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-yolo-order-")));
  const append = (type: string, data: unknown) => appendEvent(db, "node-a", clock, { thread: "t1", type, data });
  append("thread.created", { title: "T", model: "m", effort: "medium", system: "s", workspace, tools: toApiTools([tool]) });
  let calls = 0;
  const llm = createFakeLlm(() => {
    calls += 1;
    if (calls === 2) {
      append("msg.user", { text: "and the tests", clientId: "m-1", delivery });
      append("perm.mode_changed", { mode: "yolo", by: "owner", capTokens: cap });
    }
    return calls <= steps ? { text: `step ${calls}`, toolCalls: [{ name: "write_file", input: {} }] } : { text: "done" };
  });
  let commits = 0;
  const checkpoint = async () => `commit-${++commits}`;
  const replies = createReplies({ db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools: [tool], checkpoint, freeBytes: () => 50 * 1024 ** 3 });
  append("msg.user", { text: "go", clientId: "go" });
  replies.start("t1");
  // A queued message starts its own reply once the first ends.
  for (let i = 0; i < 2; i++) {
    while (replies.isRunning("t1")) await Bun.sleep(1);
    await Bun.sleep(20);
  }
  // What desk's own count says the session spent, read as the session ends.
  const { spent } = threadMode(db, "t1");
  append("perm.mode_changed", { mode: "default", by: endBy });
  return { log: threadEvents(db, "t1"), spent };
}

const commitOf = (log: StoredEvent[], id: string) => (log.find((event) => event.id === id)?.data as { commit?: string }).commit;
const asked = (log: StoredEvent[]) => desk.posted.map((post) => commitOf(log, post.body.checkpointEventId));

async function noticeShown(log: StoredEvent[], which: "first" | "last") {
  const modeChanges = log.filter((event) => event.type === "perm.mode_changed");
  const event = which === "first" ? modeChanges[0]! : modeChanges.at(-1)!;
  const store = createStore();
  return mount(store, <YoloNotice event={event} events={displayOrder(log)} store={store} />);
}

for (const delivery of ["steer", "queue"] as const) {
  test(`the YOLO-on notice rewinds to the session's first checkpoint, whatever the display order (${delivery})`, async () => {
    const { log } = await logWith(delivery, 2_000_000, "owner");
    const ui = await noticeShown(log, "first");
    expect(ui.has("Rewind files to before YOLO")).toBe(true);
    desk.changes.files = ["a.txt"];
    await ui.click("Rewind files to before YOLO");
    await ui.click("Rewind");
    expect(asked(log)).toEqual(["commit-2"]);
    await ui.unmount();
  });

  test(`the YOLO-off notice lists the files changed since the session's first checkpoint (${delivery})`, async () => {
    const { log } = await logWith(delivery, 2_000_000, "owner");
    const ui = await noticeShown(log, "last");
    expect(ui.has("Show files changed while YOLO was on")).toBe(true);
    await ui.unmount();
  });
}

test("the cap notice counts what the session spent, not what the display order puts before it", async () => {
  const { log, spent } = await logWith("steer", 20, "cap", 4);
  const ui = await noticeShown(log, "last");
  expect(ui.text()).toContain(`the spending cap was reached (${spent} of 20 tokens)`);
  await ui.unmount();
});
