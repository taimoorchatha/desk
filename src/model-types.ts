// The model side of desk's shared types, kept apart so src/types.ts stays under
// 500 lines. src/types.ts re-exports every name, so imports go through it.
import type Anthropic from "@anthropic-ai/sdk";
import type { RememberedOptions } from "./agents/options.ts";
import type { Effort, Usage } from "./types.ts";

// efforts: the levels the model takes, from the model list; empty if it takes none.
// The rest is for models beyond Claude (docs/spec/providers.md, decision 7), and
// absent means unknown: provider is the endpoint id ("anthropic" when absent);
// tools says how well it calls tools; maxOutput is its most output tokens per
// reply; note is one line the picker shows.
export type ToolSupport = "native" | "prompted" | "none" | "unknown";
export type ModelInfo = {
  id: string;
  name: string;
  contextWindow: number;
  efforts: Effort[];
  provider?: string;
  tools?: ToolSupport;
  vision?: boolean;
  thinking?: boolean;
  maxOutput?: number;
  note?: string;
  agentOptions?: RememberedOptions; // an agent: what it offered, by model, for a new chat to pick from
};

// What a request to a model on an endpoint is shaped by: the effort levels it
// takes, and its output limit if known.
export type ModelFacts = { efforts: Effort[]; maxOutput?: number };

// A per-message effort change (beta): a system message with no content that sets
// the effort from where it sits, so the cached prefix before it still holds.
export type EffortMessage = { role: "system"; content: []; output_config: { effort: Effort } };

// One output item of an OpenAI Responses reply, stored exactly as the server sent
// it. desk reads message, function_call and reasoning (src/llm/content.ts); any
// other type is kept untouched.
export type ResponsesItem = { type: string; [field: string]: unknown };

// A reply's content in the shape of the provider that made it.
export type ReplyContent = (Anthropic.ContentBlock | ResponsesItem)[];

// An assistant turn as the builder passes it on: the stored reply, unchanged.
export type AssistantTurn = { role: "assistant"; content: ReplyContent };

export type LlmRequest = {
  provider?: string; // the chat's endpoint; absent means "anthropic"
  model: string;
  effort: Effort; // top-level; effort messages override it from where they sit
  system: string;
  messages: (Anthropic.MessageParam | EffortMessage | AssistantTurn)[];
  tools: Anthropic.Tool[]; // pinned when the thread was created; empty for M1 threads
  maxTokens: number;
  facts?: ModelFacts; // a chat on an endpoint: its thread.model_facts for this model
};

export type LlmEvent =
  | { type: "text"; delta: string } // visible answer text
  | { type: "status"; text: string }; // e.g. "rate limited; retrying in 15s"

export type LlmResult = {
  provider?: string; // stored on msg.assistant as it is
  model: string;
  content: ReplyContent;
  stopReason: string | null;
  usage: Usage;
  inputTransformations?: unknown[];
};

// What a compaction request returned: the block, or nothing with another stop
// reason. usage is summed over the API's usage.iterations.
export type CompactResult = { content: ReplyContent; stopReason: string | null; usage: Usage };

// What would make a reply run without the owner's own message: another chat's
// message, a resume after a restart, or YOLO's next step.
export type BackgroundCause = "peer" | "resume" | "yolo";

export interface Llm {
  listModels(): Promise<ModelInfo[]>;
  stream(req: LlmRequest, onEvent: (e: LlmEvent) => void, signal: AbortSignal): Promise<LlmResult>;
  // An Llm that serves endpoints reads a model's facts here, for the log to keep.
  modelFacts?(provider: string, model: string): Promise<ModelFacts>;
  // Why a chat on this provider may not run for that cause, in words for the
  // chat, or null when it may. ChatGPT's plan needs the owner's consent first.
  backgroundRefusal?(provider: string, cause: BackgroundCause): string | null;
  // The API's own summary of the request's conversation (docs/spec/compaction.md,
  // decision 14). Absent where the provider has none: desk writes its own then.
  compact?(req: LlmRequest, instructions: string, signal: AbortSignal): Promise<CompactResult>;
}
