// Which provider and model a new thread starts on, and whether a thread may
// change to another model (docs/spec/providers.md, decision 3: a chat is
// pinned to one provider, and its model changes only within it).
import { ANTHROPIC, providerOf } from "../llm/providers.ts";
import type { ModelInfo } from "../types.ts";

// A bare new thread waits this long for the model list, then keeps the
// default; the real list goes over the network, like chooseLlm's at start-up.
const MODEL_LIST_WAIT_MS = 1500;

// The model list, or undefined if listing fails or is slow, so the network
// never stops or stalls a request that only wants to check it.
export async function listModelsQuickly(models: () => Promise<ModelInfo[]>): Promise<ModelInfo[] | undefined> {
  let timer: Timer | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), MODEL_LIST_WAIT_MS);
  });
  try {
    const listed = await Promise.race([models(), timedOut]);
    return listed === "timeout" ? undefined : listed;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export type Start = { provider?: string; model: string };
type Wanted = { provider?: string; model?: string };

const named = (id: string | undefined) => (id === undefined || id === ANTHROPIC ? undefined : id);
const LIST_DIDNT_ANSWER = { problem: "The model list didn't answer; try again." };

// With no list, desk can't tell which provider carries a model, and guessing
// Anthropic would send the owner's first message to the wrong server. So a
// chat starts only on a pair the owner saved (the defaults), or a model with
// the provider they named; anything else waits for the list.
function startWithoutList(wanted: Wanted, defaults: { provider?: string; model: string }): Start | { problem: string } {
  const isDefaultProvider = (id: string | undefined) => providerOf({ provider: id }) === providerOf(defaults);
  if (wanted.provider !== undefined && wanted.model) return { provider: named(wanted.provider), model: wanted.model };
  if (wanted.provider !== undefined) return isDefaultProvider(wanted.provider) ? { provider: named(wanted.provider), model: defaults.model } : LIST_DIDNT_ANSWER;
  if (wanted.model === undefined || wanted.model === defaults.model) return { provider: named(defaults.provider), model: wanted.model ?? defaults.model };
  return LIST_DIDNT_ANSWER;
}

// provider is left out for Anthropic, which a thread.created without one means.
export function chooseStart(listed: ModelInfo[] | undefined, wanted: Wanted, defaults: { provider?: string; model: string }): Start | { problem: string } {
  if (!listed) return startWithoutList(wanted, defaults);
  const isExplicit = wanted.provider !== undefined;
  const provider = wanted.provider ?? (wanted.model ? undefined : defaults.provider);
  const model = wanted.model ?? defaults.model;

  const ofProvider = provider ? listed.filter((info) => providerOf(info) === provider) : listed;
  if (isExplicit && ofProvider.length === 0) return { problem: `${provider} lists no models. Is it set up?` };
  // A default provider that lists nothing, such as one that is down, doesn't stop a new chat.
  const pool = ofProvider.length > 0 ? ofProvider : listed;

  const match = pool.find((info) => info.id === model);
  if (wanted.model && !match && isExplicit) return { problem: `${provider} doesn't list ${model}.` };
  if (wanted.model && !match) return { model };
  const pick = match ?? pool[0];
  if (!pick) return { provider: named(provider), model };
  return { provider: named(providerOf(pick)), model: pick.id };
}

// Why a thread pinned to `pinned` can't take `model`, or undefined. A model the
// lists don't show is allowed, as it always was; one only another provider lists is not.
export function modelRefusal(listed: ModelInfo[] | undefined, pinned: string, model: string): string | undefined {
  const named = listed?.filter((info) => info.id === model) ?? [];
  if (named.length === 0 || named.some((info) => providerOf(info) === pinned)) return undefined;
  return `Start a new chat to use ${providerOf(named[0]!)}.`;
}
