// Shared contracts for M1. Every module imports these; change them only by
// agreement, because parallel work depends on them staying put.
import type Anthropic from "@anthropic-ai/sdk";

// ---------- Events (the log) ----------

export type DeskEvent = {
  id: string; // UUIDv7, unique on every machine
  origin: string; // node id that wrote it
  originSeq: number; // 1, 2, 3… per node, no gaps
  thread: string;
  parent?: string; // previous conversation event on this branch
  type: string; // namespaced: "msg.user", "execution.ended", ...
  v: number; // version of this type's data shape
  at: string; // hybrid logical clock, sortable string
  epoch: number; // hand-off generation of the thread (always 0 in M1)
  data: unknown;
};

// A stored event plus this node's local arrival number, used as the cursor.
export type StoredEvent = DeskEvent & { cursor: number };

export type AppendInput = {
  thread: string;
  type: string;
  data: unknown;
  parent?: string;
  v?: number; // defaults to 1
};

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

// Data shapes of the M1 event types, keyed by type.
export type EventData = {
  "thread.created": { title: string; model: string; effort: Effort; system: string };
  "thread.renamed": { title: string };
  "msg.user": { text: string; clientId: string };
  "execution.started": { executionId: string };
  "msg.assistant": {
    executionId: string;
    model: string;
    content: Anthropic.ContentBlock[]; // exactly as the API returned it
    stopReason: string | null;
    usage: Usage;
  };
  "execution.ended": {
    executionId: string;
    outcome: "done" | "stopped" | "failed" | "cut";
    error?: string;
  };
};

export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

export type ThreadSummary = {
  id: string;
  title: string;
  model: string;
  updatedAt: string; // HLC of the newest event
  running: boolean;
};

// ---------- Models ----------

export type ModelInfo = { id: string; name: string; contextWindow: number };

export type LlmRequest = {
  model: string;
  effort: Effort;
  system: string;
  messages: Anthropic.MessageParam[];
  maxTokens: number;
};

export type LlmEvent =
  | { type: "text"; delta: string } // visible answer text
  | { type: "status"; text: string }; // e.g. "rate limited; retrying in 15s"

export type LlmResult = {
  model: string;
  content: Anthropic.ContentBlock[];
  stopReason: string | null;
  usage: Usage;
};

export interface Llm {
  listModels(): Promise<ModelInfo[]>;
  stream(req: LlmRequest, onEvent: (e: LlmEvent) => void, signal: AbortSignal): Promise<LlmResult>;
}

// ---------- Live wire protocol (WebSocket /api/live) ----------

export type ClientFrame = { type: "hello"; after: number };

export type ServerFrame =
  | { type: "event"; event: StoredEvent } // durable, replayed then live
  | { type: "synced"; cursor: number } // replay finished; live from here
  | { type: "live.text"; thread: string; executionId: string; delta: string }
  | { type: "live.snapshot"; thread: string; executionId: string; text: string }
  | { type: "live.status"; thread: string; executionId: string; text: string };
