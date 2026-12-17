// The peer limits are the owner's, from the `limits` section of
// permissions.json, read on every send; without one they stay desk's own.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { createClock } from "../../src/node/clock.ts";
import { loadLimits } from "../../src/permissions/limits.ts";
import { createPeerSeam } from "../../src/peers/seam.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations } from "../../src/store/events.ts";
import type { AppendInput } from "../../src/types.ts";
import { peerDesk, workspaceDir } from "./desk.ts";

const clock = createClock();
const home = mkdtempSync(join(tmpdir(), "desk-peer-limits-"));
const owner = join(home, "permissions.json");
const savedHome = config.home;
const readMessage = { name: "read_message", description: "read", input_schema: { type: "object" as const } };
let db: Database;

// loadLimits follows config.home, so the owner's own file is never read.
beforeAll(() => (config.home = home));

afterAll(() => {
  config.home = savedHome;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  for (const id of ["a", "b"]) {
    const data = { title: id, model: "m", effort: "medium", system: "s", workspace: "/w", tools: [readMessage] };
    appendEvent(db, "node-a", clock, { thread: id, type: "thread.created", data });
  }
});

// A send from chat a to chat b, as message `hops + 1` in its chain.
function sendAtHop(hops: number) {
  const append = (...inputs: AppendInput[]) => inputs.forEach((input) => appendEvent(db, "node-a", clock, input));
  const seam = createPeerSeam({ db, append, pending: () => {}, limits: () => loadLimits().limits.peers });
  const chain = { thread: "a", origin: "exec-1", originThread: "a", hops };
  return seam.forExecution(chain).deliverPeer({ target: "b", kind: "send", text: "hi", call: "c1" });
}

test("a hop limit the owner raised lets a fourth hop through, and names itself at the fifth", () => {
  writeFileSync(owner, JSON.stringify({ rules: [], limits: { peers: { maxHops: 4 } } }));
  expect(typeof sendAtHop(3)).toBe("object");
  expect(sendAtHop(4)).toBe("This would be message 5 in a chain of chats; at most 4 are allowed.");
});

test("a broken file, or a misspelt limit, keeps three hops", () => {
  const refusal = "This would be message 4 in a chain of chats; at most 3 are allowed.";
  writeFileSync(owner, '{"limits": {"peers": {"maxHops": 9}');
  expect(sendAtHop(3)).toBe(refusal);
  writeFileSync(owner, JSON.stringify({ limits: { peers: { maxHops: 9, maxHopz: 1 } } }));
  expect(sendAtHop(3)).toBe(refusal);
});

test("the waiting and per-task limits come from the file too, read on every send", () => {
  writeFileSync(owner, JSON.stringify({ limits: { peers: { maxWaiting: 2 } } }));
  expect(typeof sendAtHop(0)).toBe("object");
  expect(typeof sendAtHop(0)).toBe("object");
  expect(sendAtHop(0)).toBe('Chat "b" (b) already has 2 messages waiting. Try later.');

  writeFileSync(owner, JSON.stringify({ limits: { peers: { maxPerOrigin: 2 } } }));
  expect(sendAtHop(0)).toBe("This task has already sent 2 messages to other chats, the most it may.");
});

test("the reply loop hands its chats the owner's peer limits", async () => {
  writeFileSync(owner, JSON.stringify({ limits: { peers: { maxPerOrigin: 1 } } }));
  const desk = peerDesk({ limits: () => loadLimits().limits });
  const ws = workspaceDir();
  desk.chat("a", ws);
  desk.chat("a2", ws);
  const send = { text: "", toolCalls: [{ name: "send_to_chat", input: { chat: "a2", text: "hi" } }] };
  desk.script("a", send, send, { text: "done" });
  desk.say("a", "message A2 twice");
  await desk.allIdle("a", "a2");
  const outputs = desk.events("a", "tool.ended").map((data) => data.output);
  expect(outputs[1]).toBe("This task has already sent 1 messages to other chats, the most it may.");
});
