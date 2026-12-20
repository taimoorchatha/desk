// POST /api/threads/:id/compaction (docs/spec/compaction.md, decision 17):
// the owner's per-chat switch, stored as compaction.chat_set.
import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chatFacts } from "../../src/compaction/chat.ts";
import { createCompactionRoutes } from "../../src/http/compaction.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { ServerFrame } from "../../src/types.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
afterEach(() => desk.stop());

function start(options: Parameters<typeof startDesk>[0] = {}) {
  desk = startDesk({ ...options, extraRoutes: (_guard, deps) => createCompactionRoutes(deps) });
  const created = { title: "T", model: "fake", effort: "medium", system: "Be brief.", workspace: desk.deps.defaults.workspace, tools: [] };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "t1", type: "thread.created", data: created });
}

const chatSets = () => threadEvents(desk.db, "t1").filter((event) => event.type === "compaction.chat_set");
const set = (body: unknown) => desk.api("/api/threads/t1/compaction", body);

test("it stores the owner's choice as compaction.chat_set and publishes it", async () => {
  start();
  const frames: ServerFrame[] = [];
  desk.bus.subscribe((frame) => frames.push(frame));

  const res = await set({ auto: false });

  const [stored] = chatSets();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ eventId: stored!.id });
  expect(stored!.data).toEqual({ auto: false });
  expect(frames).toContainEqual({ type: "event", event: stored! });
});

test("the newest value of each field wins, and a field left out stays as it was", async () => {
  start();
  await set({ auto: false });
  await set({ flavour: "summary" });
  await set({ auto: true });
  await set({ auto: false });

  const facts = chatFacts(threadEvents(desk.db, "t1"));

  expect(facts.auto).toBe(false);
  expect(facts.flavour).toBe("summary");
});

test("it says why when the body changes nothing or is wrong", async () => {
  start();
  const empty = await set({});
  const wrongType = await set({ auto: "off" });
  const noFlavour = await set({ flavour: "" });

  expect(empty.status).toBe(400);
  expect(await empty.text()).toContain("Say what to change");
  expect([wrongType.status, noFlavour.status]).toEqual([400, 400]);
  expect(chatSets()).toHaveLength(0);
});

test("an unknown chat is a 404, and a signed-out request is refused with nothing written", async () => {
  start();
  expect((await desk.api("/api/threads/nope/compaction", { auto: false })).status).toBe(404);
  desk.stop();
  start({ signedIn: false });

  const res = await set({ auto: false });

  expect(res.ok).toBe(false);
  expect(chatSets()).toHaveLength(0);
});

test("it works while the chat is replying and never changes a request", async () => {
  start();
  const before = JSON.stringify(buildRequest(threadEvents(desk.db, "t1"), { maxTokens: 64000 }));
  desk.running.add("t1");

  const res = await set({ auto: false });

  expect(res.status).toBe(200);
  expect(chatSets()).toHaveLength(1);
  expect(JSON.stringify(buildRequest(threadEvents(desk.db, "t1"), { maxTokens: 64000 }))).toBe(before);
});

// Only the owner's route writes the event: no tool, and nothing a peer's
// message reaches, names it.
test("no ToolDef, src/tools/, src/peers/, src/children/ or src/agents/ file can write compaction.chat_set", () => {
  const src = resolve(import.meta.dir, "../../src");
  const inFolder = (folder: string) => readdirSync(join(src, folder), { recursive: true, encoding: "utf8" }).map((name) => join(folder, name));
  const folders = ["tools", "peers", "children", "agents"].flatMap(inFolder);
  const files = [...folders, "workspace/tool.ts"].filter((name) => name.endsWith(".ts"));
  expect(files).toContain("peers/tools.ts");
  const writers = files.filter((name) => /compaction\.chat_set|CHAT_SET/.test(readFileSync(join(src, name), "utf8")));
  expect(writers).toEqual([]);
});
