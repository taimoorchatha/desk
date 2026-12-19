// The openai-compatible provider: one adapter per endpoint the owner set up,
// their model lists, and the routing of a request by the chat's provider
// (docs/spec/providers.md, decisions 6 and 7). The endpoints are read each
// time, so a save, a hand edit or a restored settings version applies at once.
import type { Llm, LlmEvent, LlmRequest, LlmResult, ModelFacts, ModelInfo } from "../../types.ts";
import type { Endpoint } from "../endpoints.ts";
import { LlmError } from "../error.ts";
import { listModels, showOllamaModel } from "./list.ts";
import { openAiModelInfo } from "./models.ts";
import { PROFILES, SIGN_IN_FIRST, usesSignIn } from "./profiles.ts";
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

// A model the list doesn't name takes no effort and has no known limit.
function factsOf(known: ModelInfo | undefined): ModelFacts {
  return { efforts: known?.efforts ?? [], maxOutput: known?.maxOutput };
}

export function createOpenAiProvider(opts: ProviderOptions) {
  const timeoutMs = opts.timeoutMs ?? 3000;
  // Kept until the owner clicks Refresh or the endpoint's address, kind or key changes.
  const lists = new Map<string, { models: ModelInfo[]; failedAt?: number }>();
  const streams = new Map<string, Llm["stream"]>();
  const endpointKey = (endpoint: Endpoint) => `${endpoint.id} ${endpoint.kind} ${endpoint.baseUrl}`;
  const hasKey = (endpoint: Endpoint) => opts.keyFor(endpoint.baseUrl) !== undefined;
  const listKey = (endpoint: Endpoint) => `${endpointKey(endpoint)} ${hasKey(endpoint)}`;
  const readOptions = (endpoint: Endpoint) => ({ apiKey: opts.keyFor(endpoint.baseUrl)?.apiKey, fetch: opts.fetch, timeoutMs });
  async function modelsOf(endpoint: Endpoint): Promise<ModelInfo[]> {
    if (usesSignIn(endpoint)) return [];
    // Without the key it needs, a server would only refuse the question.
    if (PROFILES[endpoint.kind].key === "required" && !hasKey(endpoint)) return [];
    const key = listKey(endpoint);
    const kept = lists.get(key);
    const isFailureRemembered = kept?.failedAt !== undefined && Date.now() - kept.failedAt < FAILURE_MEMORY_MS;
    if (kept && (kept.failedAt === undefined || isFailureRemembered)) return kept.models;
    try {
      const models = await listModels(endpoint, readOptions(endpoint));
      lists.set(key, { models });
      return models;
    } catch {
      lists.set(key, { models: [], failedAt: Date.now() });
      return [];
    }
  }

  // The chat's endpoint, if it is set up and has the key it needs.
  function usableEndpoint(provider: string | undefined): Endpoint {
    const endpoint = opts.endpoints().find((candidate) => candidate.id === provider);
    if (!endpoint) throw new LlmError(`This chat's provider, ${provider}, isn't set up.`, { retryable: false });
    if (usesSignIn(endpoint)) throw new LlmError(SIGN_IN_FIRST, { retryable: false });
    const needsKey = PROFILES[endpoint.kind].key === "required" && !hasKey(endpoint);
    if (needsKey) throw new LlmError(`${endpoint.name} needs a key for this address. Add it in Settings, Model providers.`, { retryable: false });
    return endpoint;
  }

  function streamFor(endpoint: Endpoint): Llm["stream"] {
    const key = endpointKey(endpoint);
    const kept = streams.get(key);
    if (kept) return kept;
    const apiKey = () => opts.keyFor(endpoint.baseUrl)?.apiKey;
    const created = createResponsesStream({ endpoint, profile: PROFILES[endpoint.kind], apiKey, fetch: opts.fetch });
    streams.set(key, created);
    return created;
  }

  return {
    // Every working endpoint's models; one that is down or refuses is left out.
    async listModels(): Promise<ModelInfo[]> {
      return (await Promise.all(opts.endpoints().map(modelsOf))).flat();
    },
    refresh: () => lists.clear(),
    // What a request to this model is shaped by. The reply loop pins the answer
    // in the chat's log (thread.model_facts), so the list is read once per chat
    // and model. Facts that couldn't be read pin nothing: an empty answer kept
    // for good would drop the model's effort from every request.
    async modelFacts(provider: string, model: string): Promise<ModelFacts> {
      const endpoint = usableEndpoint(provider);
      // OpenAI's come from its table, so they never wait or fail.
      if (endpoint.kind === "openai") return factsOf(openAiModelInfo(model));
      // A list of ids says nothing a request uses, so it isn't worth waiting or failing for.
      if (PROFILES[endpoint.kind].models === "ids") return { efforts: [] };
      const unread = new LlmError(`desk couldn't read what ${endpoint.name} says about ${model}, which this chat's first request to it needs.`, { retryable: true });
      // Ollama is asked about this one model, as its list keeps a failed answer as "unknown".
      if (PROFILES[endpoint.kind].models === "ollama") {
        const shown = await showOllamaModel(endpoint, model, readOptions(endpoint)).catch(() => undefined);
        if (!shown) throw unread;
        return factsOf(shown);
      }
      const known = (await modelsOf(endpoint)).find((info) => info.id === model);
      if (known) return factsOf(known);
      // A list that was read without the model is read again next time, in case the model has arrived.
      const wasRead = lists.get(listKey(endpoint))?.failedAt === undefined;
      if (wasRead) lists.delete(listKey(endpoint));
      throw unread;
    },
    async stream(req: LlmRequest, onEvent: (event: LlmEvent) => void, signal: AbortSignal): Promise<LlmResult> {
      return streamFor(usableEndpoint(req.provider))(req, onEvent, signal);
    },
  };
}
