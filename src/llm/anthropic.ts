// The real model, on @anthropic-ai/sdk. Current models reject sampling
// parameters and any way of turning thinking off, so the request carries
// neither; effort is the only knob.
import Anthropic from "@anthropic-ai/sdk";
import type { Effort, Llm, LlmEvent, LlmRequest, LlmResult, ModelInfo } from "../types.ts";
import { EFFORT_MESSAGES_BETA } from "./models.ts";

const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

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
      // Effort messages are a beta, so only a request that carries one names it.
      const hasEffortMessages = req.messages.some((message) => "output_config" in message);
      const headers = hasEffortMessages ? { "anthropic-beta": EFFORT_MESSAGES_BETA } : undefined;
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
  };
}
