// Automatic compaction (docs/spec/compaction.md, decision 6): before each step
// of a reply, if the chat has neared its model's window, compact it first, so
// the step's request starts from the summary. It runs inside the execution
// reply.ts started and tracks nothing about whether a thread is running: Stop
// aborts it with the reply's own signal, and reply.ts ends the execution.
import { join } from "node:path";
import type { Bus } from "../bus.ts";
import { config } from "../config.ts";
import { listModelsQuickly } from "../http/thread-provider.ts";
import { providerOf } from "../llm/providers.ts";
import { readSettings, type Settings } from "../settings/file.ts";
import type { AppendInput, EventData, Llm, StoredEvent } from "../types.ts";
import { chatFacts } from "./chat.ts";
import { estimateTokens, repliesUnderWithdrawnCompactions } from "./cut.ts";
import { builtinFlavours, type Flavour, findFlavour, flavoursOn } from "./flavours.ts";
import { createPrepared, type Standing } from "./prepare.ts";
import { runCompaction } from "./run.ts";

export type CompactionSettings = NonNullable<Settings["compaction"]>;

// The defaults of decision 13: 80% of the window, never above 400,000 tokens,
// the ceiling Claude Code uses for 1M-token models.
const AT = 0.8;
const MAX_TOKENS = 400_000;
const WINDOWS_READ_EVERY_MS = 10 * 60_000;
const WINDOWS_RETRY_MS = 30_000;
// More than this many at the trigger in one execution means one step adds
// more than a compaction frees, and compacting again would only spend money.
// An early condense (a flavour's `due`) frees room long before the window is
// full, and a long tool loop may take many, so it is never counted.
const AUTO_PER_EXECUTION = 3;

export const THRASHING =
  "This run keeps filling the context window: a single step adds more than a compaction frees. Compact with a focus, or continue in a new chat.";

// settings: settings.json's compaction block, read at call time, so a change
// applies from the next step. now: for the window list's age.
export type AutoDeps = {
  llm: Llm;
  bus: Bus;
  append: (...inputs: AppendInput[]) => void;
  eventsOf: (thread: string) => StoredEvent[];
  settings?: () => CompactionSettings;
  flavours?: Flavour[];
  retryDelaysMs?: number[];
  now?: () => number;
};

// What one execution has done so far: compactions stored at the trigger,
// whether one failed, and whether an early condense failed.
type Tally = { compactions: number; failed: boolean; earlyFailed: boolean };

// stored: a compaction or its failure was written, which may have billed
// tokens. error: what the execution ends with when it keeps refilling the window.
export type BeforeStep = { stored: boolean; error?: string };
const NOTHING: BeforeStep = { stored: false };

export function triggerTokens(window: number, settings: CompactionSettings): number {
  return Math.floor(Math.min((settings.at ?? AT) * window, settings.maxTokens ?? MAX_TOKENS));
}

// The chat's size now. Right after a compaction, before any reply, the newest
// reply's usage still counts what was summarised, so the compaction's own
// estimate of what is left stands in for it. Right after a summary is
// withdrawn (undone or redacted), the replies written under it counted only
// the summary, so they are walked past, as wholeCut does. events: in thread order.
function sizeNow(events: StoredEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    const isWithdrawal = event.type === "context.compaction_undone" || event.type === "event.redacted";
    if (isWithdrawal) return estimateTokens(events, repliesUnderWithdrawnCompactions(events));
    if (event.type === "msg.assistant") break;
    if (event.type !== "context.compacted") continue;
    const { tokens } = event.data as EventData["context.compacted"];
    return tokens.after + estimateTokens(events.slice(i + 1));
  }
  return estimateTokens(events);
}

// Each model's window from the model list, kept in memory and read again at
// most every 10 minutes. The window shapes no request bytes, only when a
// compaction happens, so it needn't be pinned in the log. 0 means unknown.
// A list that failed or was too slow is asked again after 30 seconds, and
// chats that step meanwhile wait for the one read in flight.
function createWindows(llm: Llm, now: () => number) {
  let windows = new Map<string, number>();
  let answeredAt = -Infinity;
  let triedAt = -Infinity;
  let reading: Promise<void> | undefined;

  async function read() {
    triedAt = now();
    const listed = await listModelsQuickly(() => llm.listModels());
    if (!listed) return;
    windows = new Map(listed.map((info) => [`${providerOf(info)}/${info.id}`, info.contextWindow]));
    answeredAt = now();
  }

  return async function windowOf(provider: string, model: string): Promise<number> {
    const isStale = now() - answeredAt >= WINDOWS_READ_EVERY_MS;
    const mayTryAgain = now() - triedAt >= WINDOWS_RETRY_MS;
    if (isStale && mayTryAgain && !reading) reading = read().finally(() => (reading = undefined));
    if (reading) await reading;
    return windows.get(`${provider}/${model}`) ?? 0;
  };
}

export function createCompactions(deps: AutoDeps) {
  const fileSettings = () => readSettings(join(config.home, "settings.json")).settings;
  const settingsOf = deps.settings ?? (() => fileSettings().compaction ?? {});
  // disabledPackages, read at call time too. Settings given in place of the
  // file (tests) turn no package off, so the owner's file is never read.
  const packagesOff = deps.settings === undefined ? () => fileSettings().disabledPackages : () => undefined;
  const flavours = deps.flavours ?? builtinFlavours;
  const windowOf = createWindows(deps.llm, deps.now ?? Date.now);
  // Keyed by the running reply itself, so a tally goes when its reply does.
  const tallies = new WeakMap<object, Tally>();
  // Every flavour starts, turned off or not, so turning one on again needs no restart.
  for (const flavour of flavours) flavour.start?.({ bus: deps.bus, llm: deps.llm, append: deps.append, eventsOf: deps.eventsOf });

  // Where the chat stands against its trigger, or undefined when automatic
  // compaction doesn't run for it.
  async function standing(thread: string): Promise<Standing | undefined> {
    const settings = settingsOf();
    const chat = chatFacts(deps.eventsOf(thread));
    // A side question has at most a few steps and is never compacted.
    if (chat.kind === "btw") return undefined;
    if (!(chat.auto ?? settings.auto ?? true)) return undefined;
    // After Undo, auto waits until the owner compacts again, or it would redo
    // at once what was just undone.
    const isPaused = (settings.pauseAfterUndo ?? true) && chat.undone;
    if (isPaused) return undefined;

    const window = settings.windows?.[chat.model] ?? (await windowOf(chat.provider, chat.model));
    if (window <= 0) return undefined;
    const flavour = findFlavour(chat.flavour ?? settings.flavour, flavoursOn(packagesOff(), flavours));
    return { settings, chat, trigger: triggerTokens(window, settings), estimate: sizeNow(chat.ordered), flavour };
  }

  // Summaries written in the background after a reply, applied here at the trigger (decision 16).
  const prepared = createPrepared({ llm: deps.llm, bus: deps.bus, append: deps.append, eventsOf: deps.eventsOf, standing });

  // Compacts the chat if it is due. A failed compaction is stored and the
  // step goes on uncompacted. Throws only on abort, with nothing written.
  async function beforeStep(thread: string, execution: { executionId: string }, signal: AbortSignal): Promise<BeforeStep> {
    const tally = tallies.get(execution) ?? { compactions: 0, failed: false, earlyFailed: false };
    tallies.set(execution, tally);
    // One failure is enough: trying again each step would bill each try.
    if (tally.failed) return NOTHING;

    const now = await standing(thread);
    if (!now) return NOTHING;
    const { settings, chat, estimate, flavour } = now;
    const isOver = estimate >= now.trigger;
    const due = flavour.due?.(chat.ordered, estimate, deps.llm) ?? false;
    if (!isOver && due === false) return NOTHING;
    // A failed early condense isn't tried again in this execution, but the trigger still is.
    if (!isOver && tally.earlyFailed) return NOTHING;
    const isThrashing = isOver && tally.compactions >= AUTO_PER_EXECUTION;
    if (isThrashing) return { stored: false, error: THRASHING };

    // No model call, so the chat doesn't pause at its trigger.
    const applied = isOver && (await prepared.apply(thread, execution.executionId, estimate, signal));
    if (applied) {
      tally.compactions++;
      return { stored: true };
    }
    const runDeps = { llm: deps.llm, bus: deps.bus, append: deps.append, eventsOf: deps.eventsOf, flavours, retryDelaysMs: deps.retryDelaysMs };
    // At the trigger the chat must get under it, so only an early condense takes the flavour's cut.
    const proposed = !isOver && due !== false ? due.through : undefined;
    const run = { thread, by: "auto" as const, executionId: execution.executionId, keep: settings.instructions, flavour: flavour.id, through: proposed, early: !isOver, signal };
    const compacting = runCompaction(runDeps, run);
    prepared.holdWhile(thread, compacting);
    const result = await compacting;
    // Refused (nothing new since the last compaction): the step goes on as it is.
    if ("refused" in result) return NOTHING;
    const failed = result.outcome === "failed";
    if (failed && isOver) tally.failed = true;
    if (failed && !isOver) tally.earlyFailed = true;
    if (!failed && isOver) tally.compactions++;
    return { stored: true };
  }

  return { beforeStep };
}
