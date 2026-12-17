// The corpus the branch view is tested on must really hold each kind of turn,
// or the view's tests would pass on a thread that lacks the hard cases.
import { expect, test } from "bun:test";
import { conversationOrder } from "../../src/loop/request.ts";
import type { EventData } from "../../src/types.ts";
import { buildCorpus } from "./corpus.ts";

test("the corpus holds every kind of turn a branch must fork at", async () => {
  const { sent, log } = await buildCorpus();
  const dataOf = <T extends keyof EventData>(type: T) => log.filter((event) => event.type === type).map((event) => event.data as EventData[T]);

  expect(sent).toHaveLength(9);
  const steer = log.find((event) => (event.data as { clientId?: string }).clientId === "steer")!;
  const firstReply = log.find((event) => event.type === "msg.assistant")!;
  // Stored while the first reply streamed, so before it, and placed after that step.
  expect(steer.cursor).toBeLessThan(firstReply.cursor);
  expect(conversationOrder(log).indexOf(steer)).toBeGreaterThan(conversationOrder(log).indexOf(firstReply));
  expect(dataOf("msg.assistant")[0]!.content.filter((block) => block.type === "tool_use")).toHaveLength(3);
  expect(dataOf("msg.user").some((data) => data.delivery === "queue")).toBe(true);
  expect(dataOf("msg.user").some((data) => data.from !== undefined)).toBe(true);
  expect(dataOf("execution.ended").map((data) => data.outcome)).toEqual(expect.arrayContaining(["done", "stopped", "failed"]));
  expect(dataOf("msg.assistant").map((data) => data.stopReason)).toContain("refusal");
  const kinds = ["perm.asked", "perm.answered", "perm.rule", "checkpoint.created", "msg.system", "thread.effort_changed", "thread.model_changed"];
  const moreKinds = ["event.redacted", "thread.workspace_changed", "peer.pending", "thread.renamed", "file.claimed", "peers.muted", "package.thing"];
  expect(log.map((event) => event.type)).toEqual(expect.arrayContaining([...kinds, ...moreKinds]));
  // The redaction comes after requests that held the text, and before the last one.
  const redaction = log.find((event) => event.type === "event.redacted")!;
  expect(sent[0]!.log.at(-1)!.cursor).toBeLessThan(redaction.cursor);
  expect(sent.at(-1)!.log.some((event) => event.id === redaction.id)).toBe(true);
});
