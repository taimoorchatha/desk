// A scripted model for tests and for running desk without credentials.
// It streams canned text the same way the real adapter streams deltas.
import type { Llm, LlmEvent, LlmRequest, LlmResult } from "../types.ts";

export type FakeTurn = { text: string; chunks?: number; delayMs?: number };

const DEFAULT_CHUNKS = 4;

export function createFakeLlm(script: FakeTurn[] | ((req: LlmRequest) => FakeTurn)): Llm {
  let nextTurn = 0;

  function turnFor(req: LlmRequest): FakeTurn {
    if (typeof script === "function") return script(req);
    const turn = script[nextTurn];
    if (!turn) throw new Error(`fake model script has no turn ${nextTurn + 1}`);
    nextTurn++;
    return turn;
  }

  return {
    async listModels() {
      return [{ id: "fake", name: "Fake model", contextWindow: 1_000_000 }];
    },

    async stream(req: LlmRequest, onEvent: (e: LlmEvent) => void, signal: AbortSignal): Promise<LlmResult> {
      const turn = turnFor(req);
      const pieces = splitText(turn.text, turn.chunks ?? DEFAULT_CHUNKS);

      for (const piece of pieces) {
        await wait(turn.delayMs ?? 0, signal);
        onEvent({ type: "text", delta: piece });
      }

      return {
        model: req.model,
        content: [{ type: "text", text: turn.text, citations: null }],
        stopReason: "end_turn",
        usage: { input: 10, output: pieces.length, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };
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
