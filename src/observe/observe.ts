// The observer (docs/spec/observational-memory.md, decision 5): one bounded
// model call outside every chat, on the triage worker's pattern. A cheap
// model on the chat's own provider reads a stretch of the chat and writes
// dated notes, stored as om.observed; the request builder ignores them, so
// no chat's bytes change. A failure is stored as om.failed, and the next
// pass tries the same range again.
import { requestTokens } from "../compaction/cut.ts";
import { listModelsQuickly } from "../http/thread-provider.ts";
import { replyText } from "../llm/content.ts";
import { priceOf } from "../llm/prices.ts";
import { ANTHROPIC, providerOf } from "../llm/providers.ts";
import { isBefore } from "../loop/order.ts";
import { isRetryable, RETRY_DELAYS_MS, retryAfterMs, waitToRetry } from "../loop/retry.ts";
import { conversationOrder, threadProvider, threadSettings } from "../loop/request.ts";
import { effortFor } from "../settings/file.ts";
import type { AppendInput, Llm, LlmRequest, LlmResult, ModelInfo, StoredEvent } from "../types.ts";
import type { ObserveEventData } from "./events.ts";
import { logText, observationLog, observationText } from "./log.ts";
import { OBSERVER_PROMPT, observerMessage } from "./prompt.ts";
import { rangeItems, rangeTranscript, splitRange } from "./range.ts";

const MAX_TOKENS = 4000;
const OBSERVE_MS = 60_000;
const CHARS_PER_TOKEN = 3.5;
// Everything the observer reads, prompt and notes included: under Haiku
// 5.5's 100,000-token long-prompt rate. Its notes so far take at most 8,000.
const MESSAGE_TOKENS = 60_000;
const NOTES_TOKENS = 8000;
const PAUSE_AFTER_FAILURES = 3;

export const DATED_LINE = /^\s*- \(\d{1,2}:\d{2}\) \[(high|medium|low|done)\]/m;
const REDACTED_MEANWHILE = "a message was redacted while the observer read it";

// eventsOf: a chat's view as stored now, its inherited events included.
// observeMs and retryDelaysMs: tests set them short.
export type ObserveDeps = {
  llm: Llm;
  append: (...inputs: AppendInput[]) => void;
  eventsOf: (thread: string) => StoredEvent[];
  observeMs?: number;
  retryDelaysMs?: number[];
};

// chosen: the owner's observational.model, if set. signal: Stop; aborted,
// nothing is written and the call throws.
export type ObserveRun = { thread: string; view: StoredEvent[]; from: string | null; through: string; chosen?: { provider: string; model: string }; signal?: AbortSignal };

export type Observed = { passes: number } | { failed: string };

export type Model = { provider: string; model: string; info?: ModelInfo };

// The owner's pick; else the cheapest priced model the chat's provider
// lists; else the chat's own model. Never another provider unless the owner
// says so, so a chat's text stays with the provider it was sent to.
export function observerModel(view: StoredEvent[], listed: ModelInfo[] | undefined, chosen?: { provider: string; model: string }): Model {
  const find = (provider: string, model: string) => listed?.find((each) => each.id === model && providerOf(each) === provider);
  if (chosen) return { ...chosen, info: find(chosen.provider, chosen.model) };
  const provider = threadProvider(view);
  const inputPrice = (model: ModelInfo) => priceOf(provider, model.id)?.input;
  const priced = (listed ?? []).filter((each) => providerOf(each) === provider && inputPrice(each) !== undefined);
  const cheapest = priced.sort((a, b) => inputPrice(a)! - inputPrice(b)!)[0];
  if (cheapest) return { provider, model: cheapest.id, info: cheapest };
  const model = threadSettings(view).model;
  return { provider, model, info: find(provider, model) };
}

// Why the observer may not run for this chat, such as a ChatGPT plan with
// background use off; null when it may. Its provider is observerModel's.
export function observerRefusal(llm: Llm, view: StoredEvent[], chosen?: { provider: string; model: string }): string | null {
  return llm.backgroundRefusal?.(chosen?.provider ?? threadProvider(view), "peer") ?? null;
}

// Why background passes are paused: the newest reason, after three failed
// passes in a row since the last pass or condense point.
export function observerFailing(view: StoredEvent[]): string | undefined {
  let failures = 0;
  let reason: string | undefined;
  for (let i = view.length - 1; i >= 0; i--) {
    const event = view[i]!;
    if (event.type === "om.observed" || event.type === "context.compacted") break;
    const data = event.data as ObserveEventData["om.failed"];
    if (event.type !== "om.failed" || data.what !== "observe") continue;
    failures++;
    reason ??= data.reason;
  }
  return failures >= PAUSE_AFTER_FAILURES ? reason : undefined;
}

// The range's size from usage: the request that ended at `through` less the
// one that ended at `from`, when no compaction stands between them; else
// its transcript's characters.
function rangeTokens(view: StoredEvent[], from: string | null, through: string, chars: number): number {
  const estimate = Math.ceil(chars / CHARS_PER_TOKEN);
  const answering = (end: string) => view.find((event) => event.type === "msg.assistant" && event.parent === end);
  const last = answering(through);
  const first = from === null ? undefined : answering(from);
  const isSized = last !== undefined && (from === null || first !== undefined);
  if (!isSized) return estimate;
  const compactedBetween = view.some((event) => event.type === "context.compacted" && (!first || isBefore(first, event)) && isBefore(event, last));
  if (compactedBetween) return estimate;
  const size = requestTokens(last) - (first ? requestTokens(first) : 0);
  return size > 0 ? size : estimate;
}

// The newest notes that fit, from a line's start.
function newestNotes(log: string): string {
  const room = NOTES_TOKENS * CHARS_PER_TOKEN;
  if (log.length <= room) return log;
  const tail = log.slice(log.length - room);
  return tail.slice(tail.indexOf("\n") + 1);
}

// One call within its time. Passing trouble gets the reply loop's retries.
// The reflector's call (reflect.ts) goes through here too, with its own time.
export async function callObserver(deps: ObserveDeps, request: LlmRequest, signal: AbortSignal, ms = deps.observeMs ?? OBSERVE_MS): Promise<LlmResult | "timed out"> {
  const delays = deps.retryDelaysMs ?? RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(ms);
    try {
      return await deps.llm.stream(request, () => {}, AbortSignal.any([signal, timeout]));
    } catch (err) {
      if (signal.aborted) throw err;
      if (timeout.aborted) return "timed out";
      const canRetry = attempt < delays.length && isRetryable(err);
      if (!canRetry) throw err;
      await waitToRetry(retryAfterMs(err) ?? delays[attempt]!, signal);
    }
  }
}

// No tools, and the system prompt names the call: the observer's by default, the reflector's from reflect.ts.
export function requestFor(model: Model, message: string, system = OBSERVER_PROMPT, maxTokens = MAX_TOKENS): LlmRequest {
  const effort = effortFor({ effort: "low", efforts: {} }, model.model, model.info?.efforts);
  const request: LlmRequest = { provider: model.provider, model: model.model, effort, system, messages: [{ role: "user", content: message }], tools: [], maxTokens };
  // The OpenAI adapter sends its cap only when it knows the model's maximum.
  if (model.provider !== ANTHROPIC) request.facts = { efforts: model.info?.efforts ?? [], maxOutput: model.info?.maxOutput ?? maxTokens };
  return request;
}

// A redaction stored while the call ran, which the notes may quote: they
// are dropped, as compaction drops its summary (run.ts). The view, not the
// thread's own events, because a branch inherits its parent's redactions.
export function redactedSince(deps: ObserveDeps, run: { thread: string; view: StoredEvent[] }): boolean {
  const read = new Set(run.view.map((event) => event.id));
  return deps.eventsOf(run.thread).some((event) => event.type === "event.redacted" && !read.has(event.id));
}

// One pass over (from, through]; appends om.observed or om.failed. order: the view's conversation order.
async function observeOnce(deps: ObserveDeps, run: ObserveRun, order: StoredEvent[], model: Model, from: string | null, through: string, notes: string): Promise<ObserveEventData["om.observed"] | { failed: string }> {
  const call = model.provider === ANTHROPIC ? { model: model.model } : { model: model.model, provider: model.provider };
  const fail = (reason: string, usage?: LlmResult["usage"]) => {
    const data: ObserveEventData["om.failed"] = { what: "observe", reason, ...call, ...(usage ? { usage } : {}) };
    deps.append({ thread: run.thread, type: "om.failed", data });
    return { failed: reason };
  };
  const transcript = rangeTranscript(rangeItems(run.view, from, through, order));
  let result: LlmResult | "timed out";
  try {
    result = await callObserver(deps, requestFor(model, observerMessage(newestNotes(notes), transcript)), run.signal ?? new AbortController().signal);
  } catch (err) {
    if (run.signal?.aborted) throw err;
    return fail((err instanceof Error ? err.message : String(err)).slice(0, 200));
  }
  if (result === "timed out") return fail("timed out");
  if (!DATED_LINE.test(replyText(result.content, "\n"))) return fail("the observer wrote no dated line", result.usage);
  if (redactedSince(deps, run)) return fail(REDACTED_MEANWHILE, result.usage);

  const data: ObserveEventData["om.observed"] = { from, through, ...call, content: result.content, usage: result.usage, tokens: rangeTokens(run.view, from, through, transcript.length) };
  deps.append({ thread: run.thread, type: "om.observed", data });
  return data;
}

// Observes (from, through], as several passes in a row when it is too long
// for one, each ending at a request end. Stops at the first failure.
export async function observe(deps: ObserveDeps, run: ObserveRun): Promise<Observed> {
  const model = observerModel(run.view, await listModelsQuickly(() => deps.llm.listModels()), run.chosen);
  const refusal = observerRefusal(deps.llm, run.view, run.chosen);
  if (refusal) return { failed: refusal };

  // Each fold below would order the whole chat again: once is enough.
  const order = conversationOrder(run.view);
  let notes = run.from === null ? "" : logText(observationLog(run.view, run.from, order));
  const room = Math.floor(MESSAGE_TOKENS * CHARS_PER_TOKEN) - OBSERVER_PROMPT.length - Math.min(notes.length, NOTES_TOKENS * CHARS_PER_TOKEN);
  const throughs = splitRange(run.view, run.from, run.through, room, order);
  if (throughs.length === 0) return { failed: "nothing to observe" };

  let from = run.from;
  for (const through of throughs) {
    const pass = await observeOnce(deps, run, order, model, from, through, notes);
    if ("failed" in pass) return pass;
    notes = [notes, observationText(pass.content)].filter((text) => text !== "").join("\n");
    from = through;
  }
  return { passes: throughs.length };
}
