// The openai-compatible provider: one adapter per endpoint the owner set up,
// their model lists, and the routing of a request by the chat's provider
// (docs/spec/providers.md, decisions 6 and 7). The endpoints are read each
// time, so a save, a hand edit or a restored settings version applies at once.
import type { Llm, LlmEvent, LlmRequest, LlmResult, ModelInfo } from "../../types.ts";
import type { Endpoint } from "../endpoints.ts";
import { LlmError } from "../error.ts";
import { listModels } from "./list.ts";
import { openAiModelInfo } from "./models.ts";
import { PROFILES } from "./profiles.ts";
import type { ModelFacts } from "./request.ts";
import { createResponsesStream } from "./stream.ts";

export type ProviderOptions = {
  endpoints: () => Endpoint[];
  keyFor: (address: string) => { apiKey: string } | undefined;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
};

// A server that failed to list is left alone this long, so a stopped one
// doesn't make every new chat wait for its timeout.
const FAILURE_MEMORY_MS = 30_000;

export function createOpenAiProvider(opts: ProviderOptions) {
  const timeoutMs = opts.timeoutMs ?? 3000;
  // Kept until the owner clicks Refresh or the endpoint's address, kind or key changes.
  const lists = new Map<string, { models: ModelInfo[]; failedAt?: number }>();
  const streams = new Map<string, Llm["stream"]>();
  const endpointKey = (endpoint: Endpoint) => `${endpoint.id} ${endpoint.kind} ${endpoint.baseUrl}`;
  const hasKey = (endpoint: Endpoint) => opts.keyFor(endpoint.baseUrl) !== undefined;

  async function modelsOf(endpoint: Endpoint): Promise<ModelInfo[]> {
    // Without the key it needs, a server would only refuse the question.
    if (PROFILES[endpoint.kind].key === "required" && !hasKey(endpoint)) return [];
    const key = `${endpointKey(endpoint)} ${hasKey(endpoint)}`;
    const kept = lists.get(key);
    const isFailureRemembered = kept?.failedAt !== undefined && Date.now() - kept.failedAt < FAILURE_MEMORY_MS;
    if (kept && (kept.failedAt === undefined || isFailureRemembered)) return kept.models;
    try {
      const models = await listModels(endpoint, { apiKey: opts.keyFor(endpoint.baseUrl)?.apiKey, fetch: opts.fetch, timeoutMs });
      lists.set(key, { models });
      return models;
    } catch {
      lists.set(key, { models: [], failedAt: Date.now() });
      return [];
    }
  }

  // What the request mapping needs from the model list. The same events must
  // give the same bytes (invariant 3), and a list changes with a Refresh, a
  // failed read or a restart. So the first answer for each model is kept for as
  // long as desk runs, and the first request waits for the list to give it.
  // OpenAI's comes from its table, so it never waits.
  const pinnedFacts = new Map<string, ModelFacts>();
  async function pinFacts(endpoint: Endpoint, model: string): Promise<void> {
    const key = `${endpointKey(endpoint)} ${model}`;
    if (pinnedFacts.has(key)) return;
    const known = endpoint.kind === "openai" ? openAiModelInfo(model) : (await modelsOf(endpoint)).find((info) => info.id === model);
    if (pinnedFacts.has(key)) return;
    pinnedFacts.set(key, { efforts: known?.efforts ?? [], maxOutput: known?.maxOutput });
  }
  const factsFor = (endpoint: Endpoint, model: string): ModelFacts => pinnedFacts.get(`${endpointKey(endpoint)} ${model}`) ?? { efforts: [] };

  function streamFor(endpoint: Endpoint): Llm["stream"] {
    const key = endpointKey(endpoint);
    const kept = streams.get(key);
    if (kept) return kept;
    const apiKey = () => opts.keyFor(endpoint.baseUrl)?.apiKey;
    const created = createResponsesStream({ endpoint, profile: PROFILES[endpoint.kind], apiKey, facts: (model) => factsFor(endpoint, model), fetch: opts.fetch });
    streams.set(key, created);
    return created;
  }

  return {
    // Every working endpoint's models; one that is down or refuses is left out.
    async listModels(): Promise<ModelInfo[]> {
      return (await Promise.all(opts.endpoints().map(modelsOf))).flat();
    },
    refresh: () => lists.clear(),
    async stream(req: LlmRequest, onEvent: (event: LlmEvent) => void, signal: AbortSignal): Promise<LlmResult> {
      const endpoint = opts.endpoints().find((candidate) => candidate.id === req.provider);
      if (!endpoint) throw new LlmError(`This chat's provider, ${req.provider}, isn't set up.`, { retryable: false });
      const needsKey = PROFILES[endpoint.kind].key === "required" && !hasKey(endpoint);
      if (needsKey) throw new LlmError(`${endpoint.name} needs a key for this address. Add it in Settings, Model providers.`, { retryable: false });
      await pinFacts(endpoint, req.model);
      return streamFor(endpoint)(req, onEvent, signal);
    },
  };
}
