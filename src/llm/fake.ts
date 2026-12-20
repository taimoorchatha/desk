// A scripted model for tests and for running desk without credentials.
// It streams canned text the same way the real adapter streams deltas, and
// can ask for tool calls the way the real model does.
import type Anthropic from "@anthropic-ai/sdk";
import type { CompactResult, Llm, LlmEvent, LlmRequest, LlmResult, Usage } from "../types.ts";

export type FakeTurn = {
  text: string;
  chunks?: number;
  delayMs?: number;
  toolCalls?: { name: string; input: unknown }[];
  stopReason?: string; // defaults to "tool_use" with calls, "end_turn" without
  thinking?: string; // starts the reply with a thinking block, as the real model does
  usage?: Usage; // what the reply says it cost, so tests can set a chat's size
};

const DEFAULT_CHUNKS = 4;

export function createFakeLlm(script: FakeTurn[] | ((req: LlmRequest) => FakeTurn)): Llm {
  let nextTurn = 0;
  let streams = 0;

  function turnFor(req: LlmRequest): FakeTurn {
    if (typeof script === "function") return script(req);
    const turn = script[nextTurn];
    if (!turn) throw new Error(`fake model script has no turn ${nextTurn + 1}`);
    nextTurn++;
    return turn;
  }

  return {
    async listModels() {
      return [{ id: "fake", name: "fake (canned)", contextWindow: 1_000_000, efforts: ["low", "medium", "high", "xhigh", "max"] }];
    },

    async stream(req: LlmRequest, onEvent: (e: LlmEvent) => void, signal: AbortSignal): Promise<LlmResult> {
      checkSystemMessages(req.messages);
      const notes = fakeNotes(req);
      if (notes !== undefined) {
        await wait(0, signal);
        const usage = { input: Math.ceil(JSON.stringify(req.messages).length / 3.5), output: Math.ceil(notes.length / 3.5), cacheRead: 0, cacheWrite: 0 };
        return { model: req.model, content: [{ type: "text", text: notes, citations: null }], stopReason: "end_turn", usage };
      }
      streams++;
      const turn = turnFor(req);
      const pieces = splitText(turn.text, turn.chunks ?? DEFAULT_CHUNKS);

      for (const piece of pieces) {
        await wait(turn.delayMs ?? 0, signal);
        onEvent({ type: "text", delta: piece });
      }

      const content: Anthropic.ContentBlock[] = [];
      if (turn.thinking !== undefined) content.push({ type: "thinking", thinking: turn.thinking, signature: "fake-signature" });
      content.push({ type: "text", text: turn.text, citations: null });
      const calls = turn.toolCalls ?? [];
      for (const [index, call] of calls.entries()) {
        // Stable across runs, and unique in a thread: the request's length
        // tells a restarted fake from the one before it, and the count of
        // this fake's turns tells apart two requests a compaction left the
        // same length.
        const id = `toolu_fake_${req.messages.length}_${streams}_${index + 1}`;
        content.push({ type: "tool_use", id, name: call.name, input: call.input, caller: { type: "direct" } });
      }
      const defaultStop = calls.length > 0 ? "tool_use" : "end_turn";

      return {
        model: req.model,
        content,
        stopReason: turn.stopReason ?? defaultStop,
        usage: turn.usage ?? { input: 10, output: pieces.length, cacheRead: 0, cacheWrite: 0 },
      };
    },

    // A summary block in the API's shape, without taking a turn from the
    // script. It refuses what the API refuses, so tests catch a bad cut.
    async compact(req: LlmRequest, _instructions: string, signal: AbortSignal): Promise<CompactResult> {
      checkSystemMessages(req.messages);
      checkCompactionRequest(req.messages);
      await wait(0, signal);
      const block = { type: "compaction", content: `Summary (fake) of ${req.messages.length} messages.`, signature: "fake-signature" };
      return { content: [block], stopReason: "compaction", usage: { input: 10 * req.messages.length, output: 20, cacheRead: 0, cacheWrite: 0 } };
    },
  };
}

// The observer's and reflector's notes (docs/spec/observational-memory.md,
// OMC), so observational memory runs offline without taking a turn from the
// script. The first lines are the prompts' own, written out here so the
// core needn't import the package. Any line with "always" in it is scripted
// as lasting: the owner's when it sits under an owner's header.
const OBSERVER = "desk observer, version 1";
const REFLECTOR = "desk reflector, version 1";
const ITEM_HEADER = /^\[(owner|assistant|tool result|message from) /;

function fakeNotes(req: LlmRequest): string | undefined {
  const isObserver = req.system.startsWith(OBSERVER);
  const isReflector = req.system.startsWith(REFLECTOR);
  if (!isObserver && !isReflector) return undefined;
  const message = req.messages[0]?.content;
  const marker = isObserver ? "CHAT" : "NOTES";
  const text = typeof message === "string" ? message : "";
  const read = text.slice(text.lastIndexOf(`<<<${marker}\n`), text.lastIndexOf(`\n${marker}>>>`)).split("\n");

  const lines = ["Date: 2026-12-19"];
  if (isReflector) {
    const kept = read.filter((line) => line.includes("(lasting"));
    lines.push(`- (12:00) [medium] The fake reflector condensed ${read.filter((line) => line.startsWith("- (")).length} lines.`, ...kept);
  } else {
    lines.push(`- (12:00) [medium] The fake observer read ${read.filter((line) => ITEM_HEADER.test(line)).length} items.`);
    let isOwners = false;
    for (const line of read) {
      if (ITEM_HEADER.test(line)) isOwners = line.startsWith("[owner ");
      const isLasting = !line.startsWith("[") && /\balways\b/i.test(line);
      if (isLasting) lines.push(`- (12:00) [high] ${line.trim()} (lasting, ${isOwners ? "owner" : "from a file"})`);
    }
  }
  lines.push("Current task: carry on.");
  return lines.join("\n");
}

// A compaction request must end on a user-role turn, so no tool call is left
// open, and may send back at most one earlier block. Effort messages, which
// carry no content, may follow that turn.
function checkCompactionRequest(messages: LlmRequest["messages"]) {
  const turns = messages.filter((message) => message.role !== "system");
  if (turns.at(-1)?.role !== "user") throw new Error("fake model: a compaction request must end on a user-role turn");
  let blocks = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    blocks += message.content.filter((block) => block.type === "compaction").length;
  }
  if (blocks > 1) throw new Error("fake model: a compaction request may carry one compaction block at most");
}

// The API rejects a system message that doesn't follow a user turn (so never
// right after an assistant turn) or that a user message follows. The fake
// rejects them too, so tests catch a note placed where the real model fails.
// An effort message, with no content, may sit anywhere.
function checkSystemMessages(messages: LlmRequest["messages"]) {
  for (const [index, message] of messages.entries()) {
    const isEffortMessage = "output_config" in message;
    if (message.role !== "system" || isEffortMessage) continue;
    const before = messages[index - 1]?.role;
    const after = messages[index + 1]?.role;
    if (before !== "user") throw new Error(`fake model: messages.${index} is a system message that doesn't follow a user turn`);
    if (after === "user") throw new Error(`fake model: messages.${index + 1} is a user message right after a system message`);
  }
}

function splitText(text: string, chunks: number): string[] {
  if (text === "") return [];
  const size = Math.ceil(text.length / Math.max(1, chunks));
  const pieces: string[] = [];
  for (let start = 0; start < text.length; start += size) {
    pieces.push(text.slice(start, start + size));
  }
  return pieces;
}

function abortError(): DOMException {
  return new DOMException("The fake model was aborted", "AbortError");
}

// Checks the signal even with no delay, so an abort between chunks is always seen.
function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
