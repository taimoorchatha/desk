// The real model, on @anthropic-ai/sdk. Current models reject sampling
// parameters and any way of turning thinking off, so the request carries
// neither; effort is the only knob.
import Anthropic from "@anthropic-ai/sdk";
import type { CompactResult, Effort, Llm, LlmEvent, LlmRequest, LlmResult, ModelInfo, Usage } from "../types.ts";
import { COMPACTION_BETA, EFFORT_MESSAGES_BETA } from "./models.ts";

const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

// Room for the summary and any thinking before it: max_tokens caps the whole
// summarisation call, and one that reaches it returns no summary.
const COMPACT_MAX_TOKENS = 16_000;

// Effort messages and compaction blocks are betas, so only a request that
// carries one names it. Without the compaction beta, the API rejects a
// request that sends a block back.
function betasFor(req: LlmRequest): string[] {
  const hasEffortMessages = req.messages.some((message) => "output_config" in message);
  const hasCompactionBlock = req.messages.some((message) => Array.isArray(message.content) && message.content.some((block) => block.type === "compaction"));
  const betas: string[] = [];
  if (hasEffortMessages) betas.push(EFFORT_MESSAGES_BETA);
  if (hasCompactionBlock) betas.push(COMPACTION_BETA);
  return betas;
}

// A compaction reply's top-level counts are zero: the summarisation call is
// billed in usage.iterations, so what it cost is their sum.
function compactionUsage(usage: Anthropic.Beta.BetaUsage): Usage {
  const iterations = usage.iterations ?? [];
  if (iterations.length === 0) {
    return { input: usage.input_tokens, output: usage.output_tokens, cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0 };
  }
  const total: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const iteration of iterations) {
    total.input += iteration.input_tokens;
    total.output += iteration.output_tokens;
    total.cacheRead += iteration.cache_read_input_tokens ?? 0;
    total.cacheWrite += iteration.cache_creation_input_tokens ?? 0;
  }
  return total;
}

// The effort levels the model list says a model takes. A list without
// capabilities offers the three that every model with effort takes.
function effortLevels(capabilities: Anthropic.Models.ModelCapabilities | null | undefined): Effort[] {
  if (!capabilities) return ["low", "medium", "high"];
  const effort = capabilities.effort;
  if (!effort.supported) return [];
  return EFFORTS.filter((level) => effort[level]?.supported);
}

// With no client given, the SDK finds ANTHROPIC_API_KEY or an `ant auth login` profile.
// The SDK never retries on its own: the reply loop does, so every wait is shown.
export function createAnthropicLlm(client: Anthropic = new Anthropic({ maxRetries: 0 })): Llm {
  return {
    async listModels() {
      const models: ModelInfo[] = [];
      for await (const model of client.models.list()) {
        models.push({
          id: model.id,
          name: model.display_name,
          contextWindow: model.max_input_tokens ?? 0,
          efforts: effortLevels(model.capabilities),
        });
      }
      return models;
    },

    async stream(req: LlmRequest, onEvent: (e: LlmEvent) => void, signal: AbortSignal): Promise<LlmResult> {
      const betas = betasFor(req);
      const headers = betas.length > 0 ? { "anthropic-beta": betas.join(",") } : undefined;
      const stream = client.messages.stream(
        {
          model: req.model,
          max_tokens: req.maxTokens,
          system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
          // An Anthropic chat never holds Responses items.
          messages: req.messages as Anthropic.MessageParam[],
          // Pinned when the thread was created, so they never change mid-thread.
          tools: req.tools,
          thinking: { type: "adaptive" },
          output_config: { effort: req.effort },
          // Top-level caching moves the breakpoint to the end of each request, so
          // every turn reuses the cached history before it.
          cache_control: { type: "ephemeral" },
        },
        { signal, headers },
      );
      stream.on("text", (delta) => onEvent({ type: "text", delta }));

      // A refusal arrives as a normal message with stop_reason "refusal";
      // the reply layer decides how to show it.
      const message = await stream.finalMessage();

      return {
        model: message.model,
        content: message.content,
        stopReason: message.stop_reason,
        usage: {
          input: message.usage.input_tokens,
          output: message.usage.output_tokens,
          cacheRead: message.usage.cache_read_input_tokens ?? 0,
          cacheWrite: message.usage.cache_creation_input_tokens ?? 0,
        },
      };
    },

    // The same body as stream()'s, so the summary is written under the chat's
    // own system prompt, tools and thinking, and reads its prompt cache. Not
    // streamed: the block arrives whole either way. The body never carries
    // context_management, stop_sequences or a forced tool_choice, which the
    // API rejects next to `compaction`.
    async compact(req: LlmRequest, instructions: string, signal: AbortSignal): Promise<CompactResult> {
      const betas = betasFor(req);
      if (!betas.includes(COMPACTION_BETA)) betas.push(COMPACTION_BETA);
      // A blank string would count as absent anyway; leaving it out says so.
      const hasInstructions = instructions.trim() !== "";
      const message = await client.beta.messages.create(
        {
          model: req.model,
          max_tokens: COMPACT_MAX_TOKENS,
          system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
          messages: req.messages as Anthropic.Beta.BetaMessageParam[],
          tools: req.tools,
          thinking: { type: "adaptive" },
          output_config: { effort: req.effort },
          cache_control: { type: "ephemeral" },
          compaction: hasInstructions ? { type: "summarize", instructions } : { type: "summarize" },
          betas,
        },
        { signal },
      );
      // No summary is still a 200: empty content and another stop reason,
      // which the runner reads. The block is kept exactly as returned.
      return { content: message.content as CompactResult["content"], stopReason: message.stop_reason, usage: compactionUsage(message.usage) };
    },
  };
}
