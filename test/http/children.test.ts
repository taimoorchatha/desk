// POST /api/threads/:id/children {whenDone}: the owner's pick for what a chat
// does when a chat under it finishes. Only the owner writes children.when_done:
// this route, and settings.json's default stored in each new chat.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { whenDoneOf } from "../../src/children/triage.ts";
import { settingsFile } from "../../src/http/settings.ts";
import { appendEvent, eventsOfTypes, threadEvents } from "../../src/store/events.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
beforeEach(() => {
  desk = startDesk();
});
afterEach(() => desk.stop());

function thread(id: string, extra: object = {}) {
  const data = { title: id, model: "fake", effort: "medium", system: "s", workspace: "/w", tools: [], ...extra };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: id, type: "thread.created", data });
}
const picks = (id: string) => threadEvents(desk.db, id).filter((event) => event.type === "children.when_done").map((event) => event.data);

test("the owner's pick is appended and published; picking it again appends nothing", async () => {
  thread("a");
  const published: string[] = [];
  desk.bus.subscribe((frame) => frame.type === "event" && published.push(frame.event.type));
  const first = await desk.api("/api/threads/a/children", { whenDone: "continue" });
  expect(await first.json()).toEqual({ whenDone: "continue", changed: true });
  const again = await desk.api("/api/threads/a/children", { whenDone: "continue" });
  expect(await again.json()).toEqual({ whenDone: "continue", changed: false });
  // "worker" is written even though it is the default, so it replaces a pick settings.json's default stored.
  await desk.api("/api/threads/a/children", { whenDone: "worker" });
  expect(picks("a")).toEqual([{ mode: "continue" }, { mode: "worker" }]);
  expect(published).toEqual(["children.when_done", "children.when_done"]);
});

test("a bad body, an unknown chat, a side question and an imported record are refused", async () => {
  thread("btw", { kind: "btw" });
  thread("rec", { kind: "imported" });
  thread("a");
  expect((await desk.api("/api/threads/a/children", { whenDone: "always" })).status).toBe(400);
  expect((await desk.api("/api/threads/nope/children", { whenDone: "note" })).status).toBe(404);
  expect((await desk.api("/api/threads/btw/children", { whenDone: "note" })).status).toBe(409);
  expect((await desk.api("/api/threads/rec/children", { whenDone: "note" })).status).toBe(409);
  expect([...picks("a"), ...picks("btw"), ...picks("rec")]).toEqual([]);
});

test("it passes the guard: no session, no pick", async () => {
  thread("a");
  const res = await fetch(`http://${desk.host}/api/threads/a/children`, {
    method: "POST",
    headers: { host: desk.host, origin: `http://${desk.host}`, "content-type": "application/json" },
    body: JSON.stringify({ whenDone: "continue" }),
  });
  expect(res.status).toBe(401);
  expect(picks("a")).toEqual([]);
});

test("settings.json's default is stored in each new chat as its own pick, so the header shows what the triage does", async () => {
  writeFileSync(settingsFile(desk.deps), JSON.stringify({ children: { whenDone: "continue" } }));
  const made = (await (await desk.api("/api/threads", {})).json()) as { id: string };
  const own = eventsOfTypes(desk.db, ["children.when_done"], made.id);
  expect(own.map((event) => event.data)).toEqual([{ mode: "continue" }]);
  expect(whenDoneOf(own)).toBe("continue");
  // The worker is what a chat with no pick does, so it is never stored.
  writeFileSync(settingsFile(desk.deps), JSON.stringify({ children: { whenDone: "worker" } }));
  const plain = (await (await desk.api("/api/threads", {})).json()) as { id: string };
  expect(picks(plain.id)).toEqual([]);
});
