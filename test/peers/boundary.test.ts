import { expect, test } from "bun:test";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { createPeerSeam } from "../../src/peers/seam.ts";
import { appendEvent } from "../../src/store/events.ts";
import type { AppendInput } from "../../src/types.ts";
import { peerDesk, readIt, workspaceDir } from "./desk.ts";

const send = (chat: string, text: string) => ({ text: "", toolCalls: [{ name: "send_to_chat", input: { chat, text } }] });
const list = (all?: boolean) => ({ text: "", toolCalls: [{ name: "list_chats", input: all ? { all } : {} }] });

// The owner's file allows every tool, which must not stand in for a pair.
function apart() {
  const desk = peerDesk();
  const [w1, w2] = [workspaceDir(), workspaceDir()];
  desk.chat("a", w1);
  desk.chat("a2", w1);
  desk.chat("b", w2);
  return { desk, w1, w2 };
}
const lastAsk = (desk: ReturnType<typeof peerDesk>, id: string) => desk.events(id, "perm.asked").at(-1);

test("a message to another workspace asks once per pair and direction, and Always pairs only that direction", async () => {
  const { desk, w1, w2 } = apart();
  desk.script("a", list(), send("b", "hello B"), { text: "sent" }, send("b", "again"), { text: "sent" });
  desk.say("a", "message B");
  await desk.until(() => desk.events("a", "perm.asked").length === 1);
  expect(desk.events("a", "tool.ended")[0].output).toBe(`a2  "A2"  workspace ${w1}`);
  expect(lastAsk(desk, "a")).toMatchObject({
    tool: "peer",
    summary: "hello B",
    pairs: [{ sender: "a", target: "b" }],
    reason: `this chat (a) wants to message chat "B" (b, workspace ${w2}).`,
  });
  expect(desk.events("b", "peer.pending")).toEqual([]);
  desk.replies().answer("a", lastAsk(desk, "a").askId, "allow_always");
  await desk.allIdle("a");
  expect(desk.events("a", "peer.paired")).toEqual([{ target: "b", workspaces: { sender: w1, target: w2 } }]);
  expect(desk.events("a", "perm.rule")).toEqual([]);

  desk.say("a", "and again");
  await desk.until(() => desk.events("b", "peer.pending").length === 2);
  expect(desk.events("a", "perm.asked")).toHaveLength(1);

  // Once B has taken in both messages, its owner has it message A.
  await desk.until(() => desk.events("b", "execution.ended").length === 2);
  desk.script("b", send("a", "back"));
  desk.say("b", "reply to A");
  await desk.until(() => desk.events("b", "perm.asked").length === 1);
  expect(lastAsk(desk, "b").pairs).toEqual([{ sender: "b", target: "a", workspaces: { sender: w2, target: w1 } }]);
});

test("a message relayed across a workspace also needs the chat where the chain began", async () => {
  const { desk, w2 } = apart();
  desk.chat("c", w2);
  desk.script("a", send("b", "ask C for me"), { text: "sent" });
  desk.script("b", readIt, send("c", "from A, via B"), { text: "sent" });
  desk.say("a", "relay through B");
  await desk.until(() => desk.events("a", "perm.asked").length === 1);
  desk.replies().answer("a", lastAsk(desk, "a").askId, "allow_once");
  // Working for A, B's send asks first, then the pair: B to C is one workspace, A to C isn't.
  await desk.until(() => desk.events("b", "perm.asked").length === 1);
  desk.replies().answer("b", lastAsk(desk, "b").askId, "allow_once");
  await desk.until(() => desk.events("b", "perm.asked").length === 2);
  expect(lastAsk(desk, "b")).toMatchObject({ tool: "peer", pairs: [{ sender: "a", target: "c" }], once: true, peer: { sender: "a" } });
  desk.replies().answer("b", lastAsk(desk, "b").askId, "allow_once");
  await desk.until(() => desk.events("c", "peer.pending").length === 1);
  expect(desk.events("c", "peer.pending")[0]).toMatchObject({ hops: 2, originThread: "a", from: { thread: "b" } });
});

test("list_chats {all} asks the owner, once only, before showing chats in other workspaces", async () => {
  const { desk, w2 } = apart();
  desk.script("a", list(true), { text: "listed" });
  desk.say("a", "list everything");
  await desk.until(() => desk.events("a", "perm.asked").length === 1);
  expect(lastAsk(desk, "a")).toMatchObject({ tool: "list_chats", once: true });
  expect(desk.replies().answer("a", lastAsk(desk, "a").askId, "allow_always")).toBe("once");
  desk.replies().answer("a", lastAsk(desk, "a").askId, "allow_once");
  await desk.allIdle("a");
  expect(desk.events("a", "tool.ended")[0].output).toContain(`b  "B"  workspace ${w2}`);
});

test("a chain stops at its third hop, and a task stops after 20 messages", () => {
  const { desk, w1 } = apart();
  desk.chat("a3", w1);
  desk.chat("a4", w1);
  const append = (...inputs: AppendInput[]) => inputs.forEach((input) => appendEvent(desk.db, "node-a", desk.clock, input));
  const seam = createPeerSeam({ db: desk.db, append, pending: () => {}, limits: () => DEFAULT_LIMITS.peers });
  const deliver = (target: string, hops: number) => {
    const chain = { thread: "a", origin: "task-1", originThread: "a", hops };
    return seam.forExecution(chain).deliverPeer({ target, kind: "send", text: "x", call: "c" });
  };
  expect(typeof deliver("a2", 2)).toBe("object");
  expect(deliver("a2", 3)).toBe("This would be message 4 in a chain of chats; at most 3 are allowed.");
  // Spread over three chats, so no chat has more than 10 waiting.
  for (let sent = 1; sent < DEFAULT_LIMITS.peers.maxPerOrigin; sent++) expect(typeof deliver(["a2", "a3", "a4"][sent % 3]!, 0)).toBe("object");
  expect(deliver("a3", 0)).toBe(`This task has already sent ${DEFAULT_LIMITS.peers.maxPerOrigin} messages to other chats, the most it may.`);
});
