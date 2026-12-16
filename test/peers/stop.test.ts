import { expect, test } from "bun:test";
import { createPeerRoutes } from "../../src/http/peers.ts";
import { appendEvent } from "../../src/store/events.ts";
import { startDesk } from "../http/server.ts";
import { peerDesk, readIt, workspaceDir } from "./desk.ts";

const ask = (chat: string) => ({ text: "", toolCalls: [{ name: "ask_chat", input: { chat, question: "q" } }] });

test("Stop in the chat where a chain began withdraws its waiting messages and stops the work done for it, unanswered", async () => {
  const desk = peerDesk();
  const w = workspaceDir();
  for (const id of ["a", "b", "c"]) desk.chat(id, w);
  desk.script("c", { text: "busy", delayMs: 5000 });
  desk.say("c", "keep busy");
  desk.script("a", { text: "", toolCalls: [ask("b").toolCalls[0]!, ask("c").toolCalls[0]!] }, { text: "asked both" });
  desk.script("b", readIt, { text: "slow", delayMs: 5000 });
  desk.say("a", "ask B and C");
  await desk.until(() => desk.events("b", "msg.assistant").length === 1);
  await desk.allIdle("a");

  expect(await desk.replies().stop("a")).toBe(true);
  expect(desk.events("b", "execution.ended")).toMatchObject([{ outcome: "stopped" }]);
  expect(desk.events("b", "peer.withdrawn")).toHaveLength(1);
  expect(desk.events("c", "peer.withdrawn")).toHaveLength(1);
  expect(desk.events("b", "peer.answered")).toEqual([]);
  expect(desk.events("a", "peer.pending")).toEqual([]);
  expect(desk.replies().isRunning("c")).toBe(true);

  await desk.replies().stop("c");
  expect(desk.events("c", "execution.started")).toHaveLength(1);
});

test("Stop in the chat answering a question stops only it, and the asker hears it was stopped", async () => {
  const desk = peerDesk();
  const w = workspaceDir();
  desk.chat("a", w);
  desk.chat("b", w);
  desk.script("a", ask("b"), { text: "asked" });
  desk.script("b", readIt, { text: "partial", delayMs: 5000 });
  desk.say("a", "ask B");
  await desk.until(() => desk.events("b", "msg.assistant").length === 1);
  await desk.allIdle("a");
  expect(await desk.replies().stop("b")).toBe(true);
  await desk.until(() => desk.events("a", "peer.pending").length === 1);
  expect(desk.events("a", "peer.pending")[0].text).toStartWith('Answer from chat "B" (b): stopped before answering, 1 step,');
  expect(desk.events("b", "peer.withdrawn")).toEqual([]);
});

test("the owner's route mutes a chat and removes a pair, and nothing else can", async () => {
  const desk = startDesk({ extraRoutes: (guard, deps) => createPeerRoutes({ ...deps, guard }) });
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "b", type: "thread.created", data: { title: "B", model: "m", effort: "medium", system: "s" } });
  expect((await desk.api("/api/threads/b/peers", { mute: true, unpair: "a" })).status).toBe(200);
  const types = (await (await desk.api("/api/log")).json()).events.map((event: { type: string }) => event.type);
  expect(types).toEqual(["thread.created", "peers.muted", "peer.unpaired"]);
  expect((await desk.api("/api/threads/zz/peers", { mute: true })).status).toBe(404);
  expect((await desk.api("/api/threads/b/peers", { mute: "yes" })).status).toBe(400);
  const signedOut = await fetch(`http://${desk.host}/api/threads/b/peers`, { method: "POST", body: "{}" });
  expect(signedOut.status).toBeGreaterThanOrEqual(400);
  desk.stop();
});
