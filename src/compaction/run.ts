// Running one compaction (docs/spec/compaction.md, decision 5): cut, rebuild
// the request the chat already sent, let the chat's flavour write what
// stands in for it, and store the outcome as one append. Holding the thread
// for /compact, or running between two steps of a reply, is the caller's,
// so reply.ts stays the one owner of reply state.
import { agentProfiles } from "../agents/index.ts";
import type { Bus } from "../bus.ts";
import { buildRequest } from "../loop/request.ts";
import { isRetryable, RETRY_DELAYS_MS, retryAfterMs, waitToRetry } from "../loop/retry.ts";
import type { AppendInput, EventData, Llm, LlmRequest, StoredEvent } from "../types.ts";
import { type Cut, type CutResult, NOT_COMPACTED, percentCut, proposedCut, tokensAfter, wholeCut } from "./cut.ts";
import { type Failed, type Flavour, type FlavourRun, findFlavour, summaryFlavour, type Written } from "./flavours.ts";

// Room for the summary; the request itself already fit the window once.
const SUMMARY_MAX_TOKENS = 16_000;

const REDACTED_MEANWHILE = "a message was redacted while the summary was written; compact again";

export type RunDeps = {
  llm: Llm;
  bus: Bus;
  append: (...inputs: AppendInput[]) => void;
  eventsOf: (thread: string) => StoredEvent[];
  flavours?: Flavour[]; // builtinFlavours by default
  retryDelaysMs?: number[]; // the reply loop's by default; tests shorten them
};

// percent: /compact N%, absent for the whole cut. flavour: the chat's, by id.
// keep: the owner's "What summaries should keep" setting. through: the
// flavour's proposed cut for an early condense, checked by proposedCut.
// early: an automatic condense before the window's trigger.
export type CompactionRun = {
  thread: string;
  by: "owner" | "auto";
  executionId?: string;
  instructions?: string;
  keep?: string;
  percent?: number;
  flavour?: string;
  through?: string;
  early?: boolean;
  signal: AbortSignal;
};

// share: how much /compact N% condensed when even the oldest cut was over N.
export type RunResult = { refused: string } | { outcome: "compacted" | "failed"; share?: number };

// A thrown error gets the reply loop's retries when it is passing trouble,
// such as a 529 compaction_unavailable; anything else is a failure in the
// adapter's words. Stop is never a failure: it throws and nothing is written.
async function writeWithRetries(deps: RunDeps, flavour: Flavour, run: FlavourRun): Promise<Written | Failed> {
  const delays = deps.retryDelaysMs ?? RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await flavour.write(run);
    } catch (err) {
      if (run.signal.aborted) throw err;
      const canRetry = attempt < delays.length && isRetryable(err);
      if (!canRetry) return { failed: err instanceof Error ? err.message : String(err) };
      await waitToRetry(retryAfterMs(err) ?? delays[attempt]!, run.signal);
    }
  }
}

// A redaction stored after the runner read the view: the summary was
// written from the text before it, and stored, it would send that text in
// every later request. The redact route refuses only while a reply runs,
// and a held thread isn't running.
function redactedSince(deps: RunDeps, thread: string, view: StoredEvent[]): boolean {
  const read = new Set(view.map((event) => event.id));
  return deps.eventsOf(thread).some((event) => event.type === "event.redacted" && !read.has(event.id));
}

function failedEvent(run: CompactionRun, request: LlmRequest, failed: Failed): AppendInput {
  const data: EventData["context.compaction_failed"] = {
    by: run.by,
    ...(run.executionId === undefined ? {} : { executionId: run.executionId }),
    model: request.model,
    ...(request.provider === undefined ? {} : { provider: request.provider }),
    reason: failed.failed,
    ...(failed.usage === undefined ? {} : { usage: failed.usage }),
  };
  return { thread: run.thread, type: "context.compaction_failed", data };
}

function compactedEvent(run: CompactionRun, cut: Cut, flavour: Flavour, written: Written): AppendInput {
  const hasInstructions = run.instructions !== undefined && run.instructions.trim() !== "";
  const data: EventData["context.compacted"] = {
    how: written.how,
    by: run.by,
    ...(run.executionId === undefined ? {} : { executionId: run.executionId }),
    through: cut.through,
    model: written.model,
    ...(written.provider === undefined ? {} : { provider: written.provider }),
    content: written.content,
    stopReason: written.stopReason,
    usage: written.usage,
    ...(hasInstructions ? { instructions: run.instructions } : {}),
    tokens: { before: cut.before, after: tokensAfter(cut, written.tokens ?? written.usage.output) },
    ...(cut.percent === undefined ? {} : { percent: cut.percent }),
    // Absent means the summary, so most events never carry it.
    ...(flavour.id === summaryFlavour.id ? {} : { flavour: flavour.id }),
  };
  return { thread: run.thread, type: "context.compacted", data };
}

// An agent keeps and compacts its own history. Checked here, not in cut.ts,
// which the page imports too and so reads nothing but the chat's events.
function isAgentChat(view: StoredEvent[]): boolean {
  const created = view.find((event) => event.type === "thread.created");
  const provider = (created?.data as EventData["thread.created"] | undefined)?.provider;
  return agentProfiles.some((profile) => profile.id === provider);
}

// Appends context.compacted or context.compaction_failed. Throws only on Stop.
export async function runCompaction(deps: RunDeps, run: CompactionRun): Promise<RunResult> {
  const view = deps.eventsOf(run.thread);
  if (isAgentChat(view)) return { refused: NOT_COMPACTED };
  let cut: CutResult;
  if (run.percent !== undefined) cut = percentCut(view, run.percent);
  else if (run.through !== undefined) cut = proposedCut(view, run.through);
  else cut = wholeCut(view);
  if ("refused" in cut) return cut;

  const request = buildRequest(view, { maxTokens: SUMMARY_MAX_TOKENS, endAt: cut.through });
  const flavourRun: FlavourRun = { thread: run.thread, view, through: cut.through, request, instructions: run.instructions, keep: run.keep, percent: run.percent, llm: deps.llm, signal: run.signal };
  const live = { type: "compaction.live", thread: run.thread, before: cut.before } as const;
  deps.bus.publish({ ...live, state: "running" });
  try {
    let flavour = findFlavour(run.flavour, deps.flavours);
    let written = await writeWithRetries(deps, flavour, flavourRun);
    const events: AppendInput[] = [];
    // At the window's trigger a chat must not fail because its flavour did,
    // so the summary gets one try. Both outcomes are stored: both were billed.
    // An early condense has room to spare: its failure is only stored. A
    // flavour that can't run for this chat at all always gives way, and
    // tried nothing, so nothing of it is stored.
    const atTrigger = run.by === "auto" && run.early !== true;
    const isUnavailable = "failed" in written && written.unavailable === true;
    const mayFallBack = flavour !== summaryFlavour && (atTrigger || isUnavailable);
    if ("failed" in written && mayFallBack) {
      if (!isUnavailable) events.push(failedEvent(run, request, written));
      flavour = summaryFlavour;
      written = await writeWithRetries(deps, flavour, flavourRun);
    }
    if (!("failed" in written) && redactedSince(deps, run.thread, view)) written = { failed: REDACTED_MEANWHILE, usage: written.usage };
    const share = cut.share === undefined ? {} : { share: cut.share };
    if ("failed" in written) {
      deps.append(...events, failedEvent(run, request, written));
      return { outcome: "failed", ...share };
    }
    deps.append(...events, compactedEvent(run, cut, flavour, written));
    return { outcome: "compacted", ...share };
  } finally {
    deps.bus.publish({ ...live, state: "ended" });
  }
}
