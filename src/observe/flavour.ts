// Observational memory as a flavour of compaction
// (docs/spec/observational-memory.md, decision 4). Background passes keep
// dated notes of the chat; once its word-for-word part passes condenseAt,
// the oldest of it is swapped for those notes, already written, so nothing
// waits. The runner still owns the cut, the events, retries and the
// fallback to the summary; this file decides when, proposes where, and
// writes the text: the observation log, rendered.
import { join } from "node:path";
import type { Failed, Flavour, FlavourRun, Written } from "../compaction/flavours.ts";
import { config } from "../config.ts";
import { SUMMARY_HEADER } from "../loop/compacted.ts";
import { threadOrder } from "../loop/order.ts";
import { readSettings } from "../settings/file.ts";
import type { AppendInput, Llm, StoredEvent, Usage } from "../types.ts";
import { type Background, type BackgroundSettings, OBSERVATIONAL, OBSERVE_PACKAGE, rawStretch, startBackground } from "./background.ts";
import type { ObserveEventData } from "./events.ts";
import { logReach, observationLog, renderLog } from "./log.ts";
import { type Observed, observe, observerFailing, observerRefusal } from "./observe.ts";

const CONDENSE_AT = 60_000;
const KEEP_RAW = 0.2;
const CHARS_PER_TOKEN = 3.5;
// The passes were billed when they ran, and a blocking pass is stored as its
// own om.observed, which is billed too: the compaction itself cost nothing.
const NO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const NOT_RUNNING = "observational memory isn't running in this desk";
const NO_NOTES = "the observer wrote no notes";

type Wiring = { append: (...inputs: AppendInput[]) => void; eventsOf: (thread: string) => StoredEvent[]; background: Background };

// Read at call time, so a change to settings.json applies from the next step.
function fromSettingsFile(): BackgroundSettings {
  const { settings } = readSettings(join(config.home, "settings.json"));
  return { flavour: settings.compaction?.flavour, observational: settings.observational, disabledPackages: settings.disabledPackages };
}

const throughOf = (pass: StoredEvent) => (pass.data as ObserveEventData["om.observed"]).through;

export function createObservationalFlavour(settingsOf: () => BackgroundSettings = fromSettingsFile): Flavour {
  // The runner gives write no way to append, so each desk's start leaves its
  // own writer here, found again by the model connection the runner passes.
  const wired = new WeakMap<Llm, Wiring>();

  // Due once the word-for-word part reaches condenseAt. The cut it proposes
  // is the newest pass's `through` that leaves at least keepRaw of
  // condenseAt word for word after it, else the newest pass's. None when no
  // pass is since the active compaction, or the passes are so far behind
  // that their cut would leave a whole condense's worth: then the runner
  // cuts it all and write() observes the gap. Never while the observer may
  // not run or is paused after failing: the chat then condenses at the
  // window's trigger, as a Summary chat does, and only there falls back.
  function due(view: StoredEvent[], estimate: number, llm: Llm): false | { through?: string } {
    const settings = settingsOf().observational ?? {};
    const isRefused = observerRefusal(llm, view, settings.model) !== null;
    const isPaused = observerFailing(view) !== undefined;
    if (isRefused || isPaused) return false;
    const condenseAt = settings.condenseAt ?? CONDENSE_AT;
    const keep = (settings.keepRaw ?? KEEP_RAW) * condenseAt;
    const stretch = rawStretch(view);
    const raw = estimate - stretch.base;
    if (raw < condenseAt) return false;

    const passes = stretch.passes.filter((pass) => stretch.sizeAt(throughOf(pass)) !== undefined);
    const leftAfter = (pass: StoredEvent) => raw - stretch.sizeAt(throughOf(pass))!;
    const picked = passes.findLast((pass) => leftAfter(pass) >= keep) ?? passes.at(-1);
    if (!picked) return {};
    if (leftAfter(picked) >= condenseAt) return {};
    return { through: throughOf(picked) };
  }

  // From where the passes reach to the cut, read again once the chat's
  // background pass has landed, which may have covered some or all of it.
  async function observeGap(wiring: Wiring, run: FlavourRun): Promise<Observed> {
    const view = threadOrder(wiring.eventsOf(run.thread));
    const reached = logReach(observationLog(view, run.through), view);
    if (reached === run.through) return { passes: 0 };
    const observeDeps = { llm: run.llm, append: wiring.append, eventsOf: wiring.eventsOf };
    const gap = { thread: run.thread, view, from: reached ?? null, through: run.through, chosen: settingsOf().observational?.model, signal: run.signal };
    return observe(observeDeps, gap);
  }

  // The log up to the cut. When the passes don't reach it (the observer is
  // behind, or the cut is /compact N%'s or the window's), the gap is observed
  // first, as one blocking pass stored before the compaction.
  async function write(run: FlavourRun): Promise<Written | Failed> {
    const wiring = wired.get(run.llm);
    if (!wiring) return { failed: NOT_RUNNING };
    let log = observationLog(run.view, run.through);
    const reached = logReach(log, run.view);
    if (reached !== run.through) {
      const refusal = observerRefusal(run.llm, run.view, settingsOf().observational?.model);
      if (refusal) return { failed: refusal, unavailable: true };
      const observed = await wiring.background.whileCondensing(run.thread, () => observeGap(wiring, run));
      if ("failed" in observed) return { failed: observed.failed };
      log = observationLog(wiring.eventsOf(run.thread), run.through);
    }
    const newest = log.passes.at(-1) ?? log.reflection;
    if (!newest) return { failed: NO_NOTES };

    const { model, provider } = newest.data as ObserveEventData["om.observed"];
    const text = renderLog(log);
    const content: Written["content"] = [{ type: "text", text, citations: null }];
    // Zero usage leaves the turn's size out, so it is counted from the text
    // the compaction turn sends, under its header, as background.ts sizes it.
    const tokens = Math.ceil((SUMMARY_HEADER.length + 2 + text.length) / CHARS_PER_TOKEN);
    return { how: "desk", model, ...(provider === undefined ? {} : { provider }), content, stopReason: "end_turn", usage: NO_USAGE, tokens };
  }

  return {
    id: OBSERVATIONAL,
    label: "Observational memory",
    package: OBSERVE_PACKAGE,
    ownsBackground: true,
    due,
    write,
    start(deps) {
      const background = startBackground({ ...deps, settings: settingsOf });
      wired.set(deps.llm, { append: deps.append, eventsOf: deps.eventsOf, background });
    },
  };
}

export const observationalFlavour = createObservationalFlavour();
