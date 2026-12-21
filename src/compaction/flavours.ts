// How a compaction is written (docs/spec/compaction.md, decision 18). A
// flavour writes the content that stands in for the condensed part; the
// runner owns everything else: the cut, retries, events and live frames.
// The builder reads only context.compacted, so a new flavour needs no core
// change. The basic summary is the only one in v1; observational memory
// adds one line to builtinFlavours.
import type Anthropic from "@anthropic-ai/sdk";
import type { Bus } from "../bus.ts";
import { replyCalls } from "../llm/content.ts";
import { ON_DEMAND_COMPACTION } from "../llm/models.ts";
import { ANTHROPIC, providerOf } from "../llm/providers.ts";
import { summaryText } from "../loop/compacted.ts";
import type { AppendInput, CompactionHow, Llm, LlmRequest, LlmResult, ReplyContent, StoredEvent, Usage } from "../types.ts";
import { observationalFlavour } from "../observe/flavour.ts";
import { summaryPrompt } from "./prompt.ts";

// request: exactly the request being condensed, already sent once.
export type FlavourRun = {
  thread: string;
  view: StoredEvent[];
  through: string;
  request: LlmRequest;
  instructions?: string;
  keep?: string; // the owner's "What summaries should keep" setting
  percent?: number;
  llm: Llm;
  signal: AbortSignal;
};
// tokens: the written text's size, for a flavour whose usage doesn't give
// it (its text was billed elsewhere, or not at all); else usage.output is.
export type Written = { how: CompactionHow; model: string; provider?: string; content: ReplyContent; stopReason: string | null; usage: Usage; tokens?: number };
// failed: the reason in plain words. usage: set when the call was billed.
// unavailable: the flavour can't run for this chat at all (its background
// use is refused), not a failed try, so whoever compacts gets the summary.
export type Failed = { failed: string; usage?: Usage; unavailable?: true };

export type Flavour = {
  id: string;
  label: string; // shown in Settings → Long chats
  // The package whose switch (disabledPackages) turns it off; absent = always on.
  package?: string;
  write(run: FlavourRun): Promise<Written | Failed>;
  // Condense before the window's trigger, maybe at a cut it proposes; absent = the trigger only.
  due?(view: StoredEvent[], estimate: number, llm: Llm): false | { through?: string };
  // Does its own background work, so desk prepares no summaries for it (decision 16).
  ownsBackground?: true;
  // Starts that work; called once by the automatic check.
  start?(deps: { bus: Bus; llm: Llm; append: (...inputs: AppendInput[]) => void; eventsOf: (thread: string) => StoredEvent[] }): void;
};

const CALLED_TOOL = "the model called a tool instead of writing a summary";
const NO_TEXT = "the model wrote no summary";
const CUT_OFF = "the summary was cut off";
const DECLINED = "the model declined to write a summary";

function addUsage(a: Usage, b: Usage): Usage {
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
}

// The API answers 200 with no block and another stop reason when it wrote
// no summary; the call is still billed.
async function apiSummary(run: FlavourRun, prompt: string): Promise<Written | Failed> {
  const result = await run.llm.compact!(run.request, prompt, run.signal);
  if (result.stopReason === "compaction") return { how: "anthropic", model: run.request.model, content: result.content, stopReason: result.stopReason, usage: result.usage };
  if (result.stopReason === "max_tokens") return { failed: CUT_OFF, usage: result.usage };
  if (result.stopReason === "refusal") return { failed: DECLINED, usage: result.usage };
  return { failed: `the API wrote no summary (it stopped with ${result.stopReason ?? "no reason"})`, usage: result.usage };
}

// The request as sent, with the prompt as one more text block in its last
// user turn: the prefix is unchanged, so the prompt cache still holds.
function withPrompt(request: LlmRequest, prompt: string): LlmRequest {
  const messages = [...request.messages];
  const last = messages.findLastIndex((message) => message.role === "user");
  const content = messages[last]!.content as Anthropic.ContentBlockParam[];
  messages[last] = { role: "user", content: [...content, { type: "text", text: prompt }] };
  return { ...request, messages };
}

function notASummary(result: LlmResult): string | undefined {
  if (replyCalls(result.content).length > 0) return CALLED_TOOL;
  if (result.stopReason === "max_tokens") return CUT_OFF;
  if (result.stopReason === "refusal") return DECLINED;
  if (summaryText(result.content) === "") return NO_TEXT;
  return undefined;
}

// desk's own summary, on the chat's own model. A tool call is never run:
// the reply is no summary. Without tools it can't call one, so it tries once
// more with none, though that misses the prompt cache and costs more.
// Continue in a new chat (continue.ts) calls it too, since its summary goes as text.
export async function deskSummary(run: FlavourRun, prompt: string): Promise<Written | Failed> {
  const ignoreDeltas = () => {};
  let result = await run.llm.stream(withPrompt(run.request, prompt), ignoreDeltas, run.signal);
  let usage = result.usage;
  let reason = notASummary(result);
  const worthAnotherTry = reason === CALLED_TOOL || reason === NO_TEXT;
  if (worthAnotherTry) {
    // The first call was billed, so an error here is a failure that keeps
    // its cost: thrown, the runner would retry from scratch and lose it.
    try {
      result = await run.llm.stream(withPrompt({ ...run.request, tools: [] }, prompt), ignoreDeltas, run.signal);
    } catch (err) {
      if (run.signal.aborted) throw err;
      return { failed: err instanceof Error ? err.message : String(err), usage };
    }
    usage = addUsage(usage, result.usage);
    reason = notASummary(result);
  }
  if (reason) return { failed: reason, usage };

  const provider = run.request.provider === undefined ? {} : { provider: run.request.provider };
  return { how: "desk", model: result.model, ...provider, content: result.content, stopReason: result.stopReason, usage };
}

// The API's signed block where the chat's model takes one, so kept thinking
// stays valid (decision 4); desk's own summary everywhere else.
export const summaryFlavour: Flavour = {
  id: "summary",
  label: "Summary",
  write(run) {
    const prompt = summaryPrompt(run.instructions, run.keep);
    const isClaude = providerOf(run.request) === ANTHROPIC;
    const takesBlock = isClaude && ON_DEMAND_COMPACTION.has(run.request.model) && run.llm.compact !== undefined;
    return takesBlock ? apiSummary(run, prompt) : deskSummary(run, prompt);
  },
};

export const builtinFlavours: Flavour[] = [summaryFlavour, observationalFlavour];

// The flavours whose package isn't turned off. A chat that chose one that is
// then condenses with the summary, as findFlavour falls back, while what it
// already condensed is still sent: the builder reads only context.compacted.
export function flavoursOn(disabledPackages: string[] = [], flavours: Flavour[] = builtinFlavours): Flavour[] {
  return flavours.filter((flavour) => flavour.package === undefined || !disabledPackages.includes(flavour.package));
}

// An unknown or turned-off flavour falls back to the summary.
export function findFlavour(id: string | undefined, flavours: Flavour[] = builtinFlavours): Flavour {
  return flavours.find((flavour) => flavour.id === id) ?? summaryFlavour;
}
