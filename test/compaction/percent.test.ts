// /compact N%: condense the oldest part only (docs/spec/compaction.md, decision 15).
import { expect, test } from "bun:test";
import { candidates, percentCut, wholeCut } from "../../src/compaction/cut.ts";
import { threadOrder } from "../../src/loop/order.ts";
import { buildRequest } from "../../src/loop/request.ts";
import type { StoredEvent } from "../../src/types.ts";
import { createChat, SUMMARY_MAX_TOKENS } from "./chat.ts";

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const pinned = Math.ceil(11 / 3.5);

// Five exchanges whose requests grow by 100 tokens: 100 to 500.
function fiveExchanges() {
  const chat = createChat();
  const replies: StoredEvent[] = [];
  for (const n of [1, 2, 3, 4, 5]) replies.push(chat.exchange(`message ${n}`, n * 100));
  return { chat, replies };
}

test("it cuts at the newest request end that condenses at most N% of the chat less its pinned part", () => {
  const { chat, replies } = fiveExchanges();
  // The chat is 510 tokens, 506 condensable. 40% is 202.4: the second request (196) fits, the third (296) doesn't.
  const cut = percentCut(chat.view(), 40);

  expect(cut).toEqual({ through: replies[1]!.parent!, before: 510, summarised: 200, pinned, percent: 40 });
});

test("the compaction request is, byte for byte, the earlier request the chosen reply answered", () => {
  const { chat, replies } = fiveExchanges();
  const cut = percentCut(chat.view(), 60);
  if ("refused" in cut) throw new Error(cut.refused);

  const request = buildRequest(chat.view(), { maxTokens: SUMMARY_MAX_TOKENS, endAt: cut.through });

  expect(cut.through).toBe(replies[2]!.parent!);
  expect(JSON.stringify(request)).toBe(JSON.stringify(chat.sent.get(replies[2]!.id)));
});

test("in a tool loop it cuts after a step's results, never between a call and its result", () => {
  const chat = createChat();
  let result = chat.toolStep(chat.ask("read three files"), "toolu_1", "a".repeat(700), 100);
  result = chat.toolStep(result, "toolu_2", "b".repeat(700), 300);
  const last = chat.reply(result, [{ type: "text", text: "done", citations: null }], 500);
  const cut = percentCut(chat.view(), 60);
  if ("refused" in cut) throw new Error(cut.refused);

  const request = buildRequest(chat.view(), { maxTokens: SUMMARY_MAX_TOKENS, endAt: cut.through });

  expect(cut.through).not.toBe(last.parent);
  expect(request.messages.at(-1)).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "a".repeat(700) }] });
});

test("when even the oldest request end is over N%, it takes the oldest and says how much that is", () => {
  const chat = createChat();
  const first = chat.exchange("a very long paste", 1000);
  chat.exchange("short", 1100);

  // 996 of 1106 condensable tokens.
  expect(percentCut(chat.view(), 10)).toMatchObject({ through: first.parent!, percent: 10, share: 90 });
});

test("with one exchange since the last compaction it is the whole cut", () => {
  const { chat, replies } = fiveExchanges();
  const tokens = { before: 510, after: 50 };
  chat.append("context.compacted", { how: "desk", by: "owner", through: replies[4]!.parent!, model: "fake", content: [{ type: "text", text: "S." }], stopReason: "end_turn", usage, tokens });
  chat.exchange("six", 80);

  const whole = wholeCut(chat.view());
  if ("refused" in whole) throw new Error(whole.refused);

  expect(percentCut(chat.view(), 10)).toMatchObject({ through: whole.through, percent: 10 });
});

test("candidates are request ends since the active compaction, never a reply that shares a turn or has no size", () => {
  const { chat, replies } = fiveExchanges();
  const tokens = { before: 510, after: 50 };
  chat.append("context.compacted", { how: "desk", by: "owner", through: replies[2]!.parent!, model: "fake", content: [{ type: "text", text: "S." }], stopReason: "end_turn", usage, tokens });
  const six = chat.exchange("six", 150);
  chat.reply(six, [{ type: "text", text: "more", citations: null }], 160);
  chat.exchange("seven", 0);
  const eight = chat.exchange("eight", 200);

  expect(candidates(threadOrder(chat.view())).map((reply) => reply.id)).toEqual([six.id, eight.id]);
});

test("a refused whole cut refuses N% too", () => {
  const chat = createChat({ kind: "btw" });
  chat.exchange("one");

  expect(percentCut(chat.view(), 40)).toEqual(wholeCut(chat.view()));
});

test("after an Undo, a reply written under the undone summary sizes no cut: its request is no longer rebuilt", () => {
  const { chat, replies } = fiveExchanges();
  const tokens = { before: 510, after: 50 };
  const undone = chat.append("context.compacted", { how: "desk", by: "owner", through: replies[4]!.parent!, model: "fake", content: [{ type: "text", text: "S." }], stopReason: "end_turn", usage, tokens });
  // Two small requests under the summary, then the owner's Undo.
  const six = chat.exchange("six", 20);
  const seven = chat.exchange("seven", 30);
  chat.append("context.compaction_undone", { compaction: undone.id });
  // Five's request and output, six's and seven's output, and "six" and "seven" by their characters.
  const before = 500 + 10 + 10 + 10 + Math.ceil(8 / 3.5);

  const ids = candidates(threadOrder(chat.view())).map((reply) => reply.id);
  const whole = wholeCut(chat.view());
  const half = percentCut(chat.view(), 50);

  expect(ids).not.toContain(six.id);
  expect(ids).not.toContain(seven.id);
  expect(whole).toEqual({ through: replies[4]!.parent!, before, summarised: 500, pinned });
  // 50% of 512 condensable is 256: the second request (196) fits, the third (296) doesn't.
  expect(half).toEqual({ through: replies[1]!.parent!, before, summarised: 200, pinned, percent: 50 });
  const rebuilt = buildRequest(chat.view(), { maxTokens: SUMMARY_MAX_TOKENS, endAt: replies[4]!.parent! });
  expect(JSON.stringify(rebuilt)).toBe(JSON.stringify(chat.sent.get(replies[4]!.id)));
});
