// Chats talking to chats after one of them changed folder: the boundary is
// where each works now, pairs hold for the folders their card showed, and
// where a chain began is pinned in its messages.
import { expect, test } from "bun:test";
import { createPeerRoutes } from "../../src/http/peers.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { createPeerSeam } from "../../src/peers/seam.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import { startDesk } from "../http/server.ts";
import { peerDesk, readIt, workspaceDir } from "./desk.ts";

type Desk = ReturnType<typeof peerDesk>;
const send = (chat: string, text: string) => ({ text: "", toolCalls: [{ name: "send_to_chat", input: { chat, text } }] });
const write = { text: "", toolCalls: [{ name: "write_file", input: { path: "x.txt", content: "x" } }] };
const moved = (workspace: string, previous: string) => ({ type: "thread.workspace_changed", data: { workspace, previous, by: "owner" } });
const move = (desk: Desk, id: string, previous: string, workspace: string) => appendEvent(desk.db, "node-a", desk.clock, { thread: id, ...moved(workspace, previous) });
const lastAsk = (desk: Desk, id: string) => desk.events(id, "perm.asked").at(-1);
const answer = (desk: Desk, id: string, decision: "allow_once" | "allow_always" | "deny") => desk.replies().answer(id, lastAsk(desk, id).askId, decision);
const asked = (desk: Desk, id: string, count: number) => desk.until(() => desk.events(id, "perm.asked").length === count);
// What chat `thread` may reach, on an execution its owner started.
function seamOf(desk: Desk, thread: string) {
  const seam = createPeerSeam({ db: desk.db, append: () => {}, pending: () => {}, limits: () => DEFAULT_LIMITS.peers });
  return seam.forExecution({ thread, origin: "x", originThread: thread, hops: 0 });
}
function sendToB(desk: Desk) {
  desk.script("a", send("b", "hi"), { text: "sent" });
  desk.say("a", "message B");
}

test("a pair holds only while both chats are in the folders its card showed", async () => {
  const desk = peerDesk();
  const [w1, w2, w3] = [workspaceDir(), workspaceDir(), workspaceDir()];
  desk.chat("a", w1);
  desk.chat("b", w1);
  expect(seamOf(desk, "a").pairsToApprove("b")).toEqual([]);
  move(desk, "b", w1, w2);
  expect(seamOf(desk, "a").listChats(true)).toEqual([{ id: "b", title: "B", workspace: w2 }]);

  sendToB(desk);
  await asked(desk, "a", 1);
  const folders = { sender: w1, target: w2 };
  expect(lastAsk(desk, "a").pairs).toEqual([{ sender: "a", target: "b", workspaces: folders }]);
  answer(desk, "a", "allow_always");
  await desk.allIdle("a");
  expect(desk.events("a", "peer.paired")).toEqual([{ target: "b", workspaces: folders }]);
  sendToB(desk);
  await desk.until(() => desk.events("b", "peer.pending").length === 2);

  // The owner paired A with B in w2, not wherever B goes next.
  move(desk, "b", w2, w3);
  sendToB(desk);
  await asked(desk, "a", 2);
  answer(desk, "a", "deny");
  await desk.allIdle("a");
  // Back in w2, the pair is exactly what was approved.
  move(desk, "b", w3, w2);
  sendToB(desk);
  await desk.until(() => desk.events("b", "peer.pending").length === 3);
  expect(desk.events("a", "perm.asked")).toHaveLength(2);
});

test("a pair made before pairs named folders holds only while neither chat has moved", () => {
  const desk = peerDesk();
  const [w1, w2] = [workspaceDir(), workspaceDir()];
  desk.chat("a", w1);
  desk.chat("b", w2);
  appendEvent(desk.db, "node-a", desk.clock, { thread: "a", type: "peer.paired", data: { target: "b" } });
  expect(seamOf(desk, "a").pairsToApprove("b")).toEqual([]);
  move(desk, "b", w2, workspaceDir());
  expect(seamOf(desk, "a").pairsToApprove("b")).toHaveLength(1);
});

test("a card answered after its target moved sends nothing, and its Always pairs no folders either chat is in", async () => {
  const desk = peerDesk();
  const [w1, w2, w3] = [workspaceDir(), workspaceDir(), workspaceDir()];
  desk.chat("a", w1);
  desk.chat("b", w2);
  sendToB(desk);
  await asked(desk, "a", 1);
  move(desk, "b", w2, w3);
  answer(desk, "a", "allow_always");
  await desk.allIdle("a");
  const refused = 'Chat "B" (b) moved to another folder while the owner was asked; ask again.';
  expect(desk.events("a", "tool.ended")[0]).toMatchObject({ status: "error", output: refused });
  expect(desk.events("b", "peer.pending")).toEqual([]);
  sendToB(desk);
  await asked(desk, "a", 2);
  expect(lastAsk(desk, "a").pairs[0].workspaces).toEqual({ sender: w1, target: w3 });
});

test("a chain that began in another folder stays so after its origin moves into the target's folder", async () => {
  const desk = peerDesk({ peerMode: () => "own_rules" });
  const [w1, w2] = [workspaceDir(), workspaceDir()];
  desk.chat("a", w1);
  desk.chat("b", w2);
  desk.chat("c", w2);
  desk.script("a", send("b", "ask C for me"), { text: "sent" });
  // The owner moves A into C's folder while B is working for A's message.
  desk.script("b", readIt, () => (move(desk, "a", w1, w2), send("c", "from A, via B")), { text: "relayed" });
  desk.script("c", readIt, write, { text: "done" });
  desk.say("a", "relay through B");
  await asked(desk, "a", 1);
  answer(desk, "a", "allow_once");
  await asked(desk, "b", 1);
  answer(desk, "b", "allow_once");
  // B and C share a folder, and so do A and C by now; the chain began in w1.
  await asked(desk, "b", 2);
  const pairs = [{ sender: "a", target: "c", workspaces: { sender: w1, target: w2 } }];
  expect(lastAsk(desk, "b")).toMatchObject({ tool: "peer", pairs, reason: `chat "A" (a, workspace ${w1}) wants to message chat "C" (c, workspace ${w2}).` });
  answer(desk, "b", "allow_once");
  await asked(desk, "c", 1);
  expect(desk.events("c", "peer.pending")[0]).toMatchObject({ hops: 2, originThread: "a", originWorkspace: w1 });
  // "Use the chat's own rules" is for requests that began in C's folder.
  expect(lastAsk(desk, "c")).toMatchObject({ tool: "write_file", once: true, peer: { sender: "b" } });
  answer(desk, "c", "deny");
  await desk.allIdle("a", "b", "c");
});

test("a chat that moved into a folder before it sent counts as from there", async () => {
  const desk = peerDesk({ peerMode: () => "own_rules" });
  const w1 = workspaceDir();
  desk.chat("a", workspaceDir());
  desk.chat("b", w1);
  move(desk, "a", "/elsewhere", w1);
  desk.script("a", send("b", "write x"), { text: "sent" });
  desk.script("b", readIt, write, { text: "done" });
  desk.say("a", "ask B to write");
  await desk.until(() => desk.events("b", "execution.ended").length === 1);
  expect(desk.events("b", "peer.pending")[0]).toMatchObject({ originWorkspace: w1, sender: { workspace: w1 } });
  expect(desk.events("a", "perm.asked").concat(desk.events("b", "perm.asked"))).toEqual([]);
  expect(desk.events("b", "tool.ended").map((result) => result.status)).toEqual(["completed", "completed"]);
});

test("the owner's release of a claim is for the folder the chat works in now", async () => {
  const desk = startDesk({ extraRoutes: (guard, deps) => createPeerRoutes({ ...deps, guard }) });
  const { id } = (await (await desk.api("/api/threads", {})).json()) as { id: string };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: id, ...moved("/w2", desk.deps.defaults.workspace) });
  expect((await desk.api(`/api/threads/${id}/peers`, { release: "a.ts" })).status).toBe(200);
  expect(threadEvents(desk.db, id).at(-1)!.data).toEqual({ path: "a.ts", thread: id, workspace: "/w2" });
  desk.stop();
});
