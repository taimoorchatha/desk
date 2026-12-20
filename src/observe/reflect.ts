// The reflector (docs/spec/observational-memory.md, decision 7): when a
// chat's notes since the last reflection grow past reflectAt, a cheap model
// rewrites them shorter, merging related lines and condensing older ones
// more. Stored as om.reflected, which stands in for every pass up to the one
// it names; like the passes, it changes no request until the next condense
// point renders the log. The same kind of bounded call as the observer's.
import { listModelsQuickly } from "../http/thread-provider.ts";
import { replyText } from "../llm/content.ts";
import { ANTHROPIC } from "../llm/providers.ts";
import type { EventData, LlmResult, ReplyContent, StoredEvent, Usage } from "../types.ts";
import type { ObserveEventData } from "./events.ts";
import { logText, observationLog, observationText } from "./log.ts";
import { callObserver, DATED_LINE, type Model, type ObserveDeps, observerModel, redactedSince, requestFor } from "./observe.ts";
import { REFLECTOR_PROMPT, reflectorMessage } from "./prompt.ts";

const REFLECT_AT = 40_000;
const MAX_TOKENS = 16_000;
// Up to 16,000 tokens out takes a cheap model longer than a pass's 60 seconds.
const REFLECT_MS = 180_000;
const CHARS_PER_TOKEN = 3.5;
const REDACTED_MEANWHILE = "a message was redacted while the reflector read the notes";

const tokensOf = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);

// chosen: the owner's observational.model, as for the observer.
export type ReflectRun = { thread: string; view: StoredEvent[]; reflectAt?: number; chosen?: { provider: string; model: string }; signal?: AbortSignal };

export type Reflected = { reflected: ObserveEventData["om.reflected"] } | { failed: string };

function addUsage(a: Usage, b: Usage): Usage {
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
}

// A usable answer: it has a dated line. Anything else, thrown or timed out, is the reason it isn't.
async function ask(deps: ObserveDeps, model: Model, log: string, further: boolean, signal: AbortSignal): Promise<LlmResult | { reason: string; usage?: Usage }> {
  let result: LlmResult | "timed out";
  try {
    result = await callObserver(deps, requestFor(model, reflectorMessage(log, further), REFLECTOR_PROMPT, MAX_TOKENS), signal, deps.observeMs ?? REFLECT_MS);
  } catch (err) {
    if (signal.aborted) throw err;
    return { reason: (err instanceof Error ? err.message : String(err)).slice(0, 200) };
  }
  if (result === "timed out") return { reason: "timed out" };
  if (!DATED_LINE.test(replyText(result.content, "\n"))) return { reason: "the reflector wrote no dated line", usage: result.usage };
  return result;
}

// At most the notes since the newest reflection, in tokens: it and every
// pass after it, as stored. The fold drops some (redacted, repeated), so at
// or under reflectAt here nothing is due, and the whole log needn't be
// folded after every pass. view: in thread order, so a redaction comes after
// what it redacts.
function notesAtMost(view: StoredEvent[]): number {
  const redacted = new Set<string>();
  let chars = 0;
  for (let i = view.length - 1; i >= 0; i--) {
    const event = view[i]!;
    if (event.type === "event.redacted") redacted.add((event.data as EventData["event.redacted"]).target);
    const isNotes = event.type === "om.observed" || event.type === "om.reflected";
    if (!isNotes || redacted.has(event.id)) continue;
    chars += observationText((event.data as { content: ReplyContent }).content).length + 1;
    if (event.type === "om.reflected") break;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

// Tidies the chat's notes when, since the newest reflection, they are over
// reflectAt (40,000 tokens). An answer still over half of it is asked once
// more to condense further; still too long, it is kept anyway. Appends
// om.reflected or om.failed; undefined when nothing was due.
export async function reflect(deps: ObserveDeps, run: ReflectRun): Promise<Reflected | undefined> {
  const reflectAt = run.reflectAt ?? REFLECT_AT;
  if (notesAtMost(run.view) <= reflectAt) return undefined;
  const log = observationLog(run.view);
  const newest = log.passes.at(-1);
  const text = logText(log);
  if (!newest || tokensOf(text) <= reflectAt) return undefined;

  const model = observerModel(run.view, await listModelsQuickly(() => deps.llm.listModels()), run.chosen);
  const refusal = deps.llm.backgroundRefusal?.(model.provider, "peer");
  if (refusal) return { failed: refusal };
  const call = model.provider === ANTHROPIC ? { model: model.model } : { model: model.model, provider: model.provider };
  const fail = (reason: string, usage?: Usage) => {
    const data: ObserveEventData["om.failed"] = { what: "reflect", reason, ...call, ...(usage ? { usage } : {}) };
    deps.append({ thread: run.thread, type: "om.failed", data });
    return { failed: reason };
  };
  const signal = run.signal ?? new AbortController().signal;

  const first = await ask(deps, model, text, false, signal);
  if ("reason" in first) return fail(first.reason, first.usage);
  let content: ReplyContent = first.content;
  let usage = first.usage;
  const isTooLong = tokensOf(observationText(content)) > reflectAt / 2;
  if (isTooLong) {
    const second = await ask(deps, model, text, true, signal);
    if (second.usage) usage = addUsage(usage, second.usage);
    if (!("reason" in second)) content = second.content;
  }
  if (redactedSince(deps, run)) return fail(REDACTED_MEANWHILE, usage);

  const reflected: ObserveEventData["om.reflected"] = { through: newest.id, ...call, content, usage, ...(isTooLong ? { retried: true as const } : {}) };
  deps.append({ thread: run.thread, type: "om.reflected", data: reflected });
  return { reflected };
}
