// The openai-compatible provider: one adapter per endpoint the owner set up,
// their model lists, and the routing of a request by the chat's provider
// (docs/spec/providers.md, decisions 6 and 7). The endpoints are read each
// time, so a save, a hand edit or a restored settings version applies at once.
import type { Llm, LlmEvent, LlmRequest, LlmResult, ModelFacts, ModelInfo } from "../../types.ts";
import type { Endpoint } from "../endpoints.ts";
import { LlmError } from "../error.ts";
import { listModels, showOllamaModel } from "./list.ts";
import { openAiModelInfo } from "./models.ts";
import { PROFILES, usesSignIn } from "./profiles.ts";
import { createResponsesStream } from "./stream.ts";

// credentialFor is the connection's: a key, or for ChatGPT the sign-in's token
// (refresh: a new one first). hasCredential says whether there is one without
// asking a server. A ChatGPT endpoint's requests go to signInAddress, which is
// its fixed address unless the dev desk points it at a fake.
export type ProviderOptions = {
  endpoints: () => Endpoint[];
  hasCredential: (endpoint: Endpoint) => boolean;
  credentialFor: (endpoint: Endpoint, refresh?: boolean) => Promise<string | undefined>;
  signInAddress: string;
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
  const hasKey = opts.hasCredential;
  const listKey = (endpoint: Endpoint) => `${endpointKey(endpoint)} ${hasKey(endpoint)}`;
  const readOptions = async (endpoint: Endpoint) => ({ apiKey: await opts.credentialFor(endpoint), fetch: opts.fetch, timeoutMs });
  const routed = (endpoint: Endpoint) => (usesSignIn(endpoint) ? { ...endpoint, baseUrl: opts.signInAddress } : endpoint);
  // Without the key or sign-in it needs, a server would only refuse the question.
  const needsCredential = (endpoint: Endpoint) => ["required", "signin"].includes(PROFILES[endpoint.kind].key) && !hasKey(endpoint);
  async function modelsOf(endpoint: Endpoint): Promise<ModelInfo[]> {
    if (needsCredential(endpoint)) return [];
    const key = listKey(endpoint);
    const kept = lists.get(key);
    const isFailureRemembered = kept?.failedAt !== undefined && Date.now() - kept.failedAt < FAILURE_MEMORY_MS;
    if (kept && (kept.failedAt === undefined || isFailureRemembered)) return kept.models;
    try {
      const models = await listModels(routed(endpoint), await readOptions(endpoint));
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
    // A ChatGPT endpoint's credential says itself why it can't be had.
    const needsKey = PROFILES[endpoint.kind].key === "required" && !hasKey(endpoint);
    if (needsKey) throw new LlmError(`${endpoint.name} needs a key for this address. Add it in Settings, Model providers.`, { retryable: false });
    return endpoint;
  }

  function streamFor(endpoint: Endpoint): Llm["stream"] {
    const key = endpointKey(endpoint);
    const kept = streams.get(key);
    if (kept) return kept;
    const apiKey = () => opts.credentialFor(endpoint);
    const created = createResponsesStream({ endpoint: routed(endpoint), profile: PROFILES[endpoint.kind], apiKey, fetch: opts.fetch });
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
      const usesOpenAiTable = endpoint.kind === "openai" || endpoint.kind === "chatgpt";
      if (usesOpenAiTable) return factsOf(openAiModelInfo(model));
      // A list of ids says nothing a request uses, so it isn't worth waiting or failing for.
      if (PROFILES[endpoint.kind].models === "ids") return { efforts: [] };
      const unread = new LlmError(`desk couldn't read what ${endpoint.name} says about ${model}, which this chat's first request to it needs.`, { retryable: true });
      // Ollama is asked about this one model, as its list keeps a failed answer as "unknown".
      if (PROFILES[endpoint.kind].models === "ollama") {
        const shown = await showOllamaModel(endpoint, model, await readOptions(endpoint)).catch(() => undefined);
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
    // A ChatGPT token refused with a 401 is refreshed once and the request sent
    // once more. Nothing has streamed at a 401, so nothing is shown twice.
    async stream(req: LlmRequest, onEvent: (event: LlmEvent) => void, signal: AbortSignal): Promise<LlmResult> {
      const endpoint = usableEndpoint(req.provider);
      const send = streamFor(endpoint);
      try {
        return await send(req, onEvent, signal);
      } catch (err) {
        const isRefusedToken = usesSignIn(endpoint) && err instanceof LlmError && err.status === 401;
        if (!isRefusedToken) throw err;
        await opts.credentialFor(endpoint, true);
        return send(req, onEvent, signal);
      }
    },
  };
}
