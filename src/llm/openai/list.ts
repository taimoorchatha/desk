// Turns what each kind of server says about its models into ModelInfo
// (docs/spec/providers.md, decision 7). Every field read is checked at this
// boundary; what a server leaves out stays unknown. Never on the request path:
// the connection caches these lists.
import { z } from "zod";
import type { Effort, ModelInfo } from "../../types.ts";
import { type Endpoint, keyMayTravel } from "../endpoints.ts";
import { openAiModelInfo } from "./models.ts";
import { PROFILES } from "./profiles.ts";
import { readTextUpTo } from "./sse.ts";

export type ListOptions = { apiKey: string | undefined; fetch: (url: string, init: RequestInit) => Promise<Response>; timeoutMs: number };

const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];
export const effortsIn = (values: unknown): Effort[] => EFFORTS.filter((level) => Array.isArray(values) && values.includes(level));

const idList = z.looseObject({ data: z.array(z.looseObject({ id: z.string() })) });

// OpenRouter's list, the longest, is about 1 MB.
const MAX_LIST_CHARS = 8 * 1024 * 1024;

async function getJson(url: string, endpoint: Endpoint, opts: ListOptions, init: RequestInit = {}): Promise<unknown> {
  const sendsKey = opts.apiKey !== undefined && keyMayTravel(endpoint.baseUrl);
  const headers: Record<string, string> = init.body ? { "content-type": "application/json" } : {};
  if (sendsKey) headers.authorization = `Bearer ${opts.apiKey}`;
  const res = await opts.fetch(url, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(opts.timeoutMs) });
  if (!res.ok) throw new Error(`${endpoint.name} answered ${res.status} to the model list.`);
  const { text, isCut } = await readTextUpTo(res.body, MAX_LIST_CHARS);
  if (isCut) throw new Error(`${endpoint.name} sent a model list larger than 8 MB.`);
  return JSON.parse(text);
}

// Everything unknown until a server says otherwise.
export function unknownModel(id: string): ModelInfo {
  return { id, name: id, contextWindow: 0, efforts: [], tools: "unknown" };
}

const openRouterList = z.looseObject({
  data: z.array(
    z.looseObject({
      id: z.string(),
      name: z.string().optional(),
      context_length: z.number().optional(),
      supported_parameters: z.array(z.string()).optional(),
      architecture: z.looseObject({ input_modalities: z.array(z.string()).optional() }).optional(),
      top_provider: z.looseObject({ max_completion_tokens: z.number().nullish() }).optional(),
    }),
  ),
});

function fromOpenRouter(json: unknown): ModelInfo[] {
  return openRouterList.parse(json).data.map((model) => {
    const parameters = model.supported_parameters ?? [];
    const info: ModelInfo = {
      id: model.id,
      name: model.name ?? model.id,
      contextWindow: model.context_length ?? 0,
      efforts: [],
      tools: parameters.includes("tools") ? "native" : "none",
      vision: model.architecture?.input_modalities?.includes("image") ?? false,
      thinking: parameters.includes("reasoning"),
    };
    const maxOutput = model.top_provider?.max_completion_tokens;
    if (maxOutput) info.maxOutput = maxOutput;
    return info;
  });
}

// Ollama and LM Studio keep what a model can do under their own API, beside /v1.
const nativeRoot = (endpoint: Endpoint) => endpoint.baseUrl.replace(/\/v1$/, "");

const ollamaShow = z.looseObject({
  capabilities: z.array(z.string()).optional(),
  model_info: z.record(z.string(), z.unknown()).optional(),
  thinking: z.looseObject({ values: z.array(z.unknown()).optional() }).optional(),
});

// Ollama loads a model with 4k, 32k or 256k of context by its GPU's memory, and
// advises 64k at least for agents (providers.md, decision 7).
const OLLAMA_CONTEXT_NOTE = "Ollama may load this with little context. Set OLLAMA_CONTEXT_LENGTH to 64000 or more.";

// What Ollama says about one model. Throws when it can't say, so a failed
// answer is never taken for a model with no effort.
export async function showOllamaModel(endpoint: Endpoint, id: string, opts: ListOptions): Promise<ModelInfo> {
  const body = JSON.stringify({ model: id });
  const shown = ollamaShow.parse(await getJson(`${nativeRoot(endpoint)}/api/show`, endpoint, opts, { method: "POST", body }));
  const capabilities = shown.capabilities ?? [];
  const contextKey = Object.keys(shown.model_info ?? {}).find((key) => key.endsWith(".context_length"));
  const contextWindow = contextKey ? Number(shown.model_info![contextKey]) : 0;
  const hasTools = capabilities.includes("tools");
  const info: ModelInfo = { id, name: id, contextWindow: contextWindow || 0, efforts: effortsIn(shown.thinking?.values), tools: hasTools ? "native" : "none" };
  info.vision = capabilities.includes("vision");
  info.thinking = capabilities.includes("thinking");
  if (hasTools) info.note = OLLAMA_CONTEXT_NOTE;
  return info;
}

const lmStudioList = z.looseObject({
  models: z.array(
    z.looseObject({
      key: z.string(),
      type: z.string().optional(),
      display_name: z.string().optional(),
      max_context_length: z.number().optional(),
      loaded_instances: z.array(z.looseObject({ config: z.looseObject({ context_length: z.number().optional() }).optional() })).optional(),
      capabilities: z
        .looseObject({ trained_for_tool_use: z.boolean().optional(), vision: z.boolean().optional(), reasoning: z.looseObject({ allowed_options: z.array(z.unknown()).optional() }).optional() })
        .optional(),
    }),
  ),
});

function fromLmStudio(json: unknown): ModelInfo[] {
  return lmStudioList
    .parse(json)
    .models.filter((model) => model.type !== "embedding")
    .map((model) => {
      const loaded = model.loaded_instances?.[0]?.config?.context_length;
      const abilities = model.capabilities;
      return {
        id: model.key,
        name: model.display_name ?? model.key,
        contextWindow: loaded ?? model.max_context_length ?? 0,
        efforts: effortsIn(abilities?.reasoning?.allowed_options),
        // A model not trained for tools gets prompted tool use from LM Studio.
        tools: abilities?.trained_for_tool_use ? "native" : "prompted",
        vision: abilities?.vision ?? false,
        thinking: abilities?.reasoning !== undefined,
      };
    });
}

// ChatGPT's plan route answers {models: [...]}, not {data: [...]}: only the
// ones marked to list, in its order, by display name. What each can do comes
// from OpenAI's table, as on OpenAI (docs/spec/chatgpt.md, decision 1).
const chatGptList = z.looseObject({ models: z.array(z.looseObject({ slug: z.string(), display_name: z.string().optional(), visibility: z.string().optional() })) });

function fromChatGpt(json: unknown): ModelInfo[] {
  const listed = chatGptList.parse(json).models.filter((model) => model.visibility === "list");
  return listed.map((model) => {
    const known = openAiModelInfo(model.slug) ?? { ...unknownModel(model.slug), note: "Not yet known to desk." };
    return { ...known, name: model.display_name ?? known.name };
  });
}

// Every model listed under this endpoint, ready for the pickers.
export async function listModels(endpoint: Endpoint, opts: ListOptions): Promise<ModelInfo[]> {
  const source = PROFILES[endpoint.kind].models;
  const withProvider = (models: ModelInfo[]) => models.map((model) => ({ ...model, provider: endpoint.id }));
  if (source === "lmstudio") return withProvider(fromLmStudio(await getJson(`${nativeRoot(endpoint)}/api/v1/models`, endpoint, opts)));
  const json = await getJson(`${endpoint.baseUrl}/models`, endpoint, opts);
  if (source === "openrouter") return withProvider(fromOpenRouter(json));
  if (source === "chatgpt") return withProvider(fromChatGpt(json));
  const ids = idList.parse(json).data.map((model) => model.id);
  if (source === "openai") return withProvider(ids.flatMap((id) => openAiModelInfo(id) ?? []));
  // One model Ollama can't describe stays in the pickers, as unknown.
  if (source === "ollama") return withProvider(await Promise.all(ids.map((id) => showOllamaModel(endpoint, id, opts).catch(() => unknownModel(id)))));
  return withProvider(ids.map(unknownModel));
}
