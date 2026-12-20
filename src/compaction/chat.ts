// What automatic compaction needs to know about one chat (docs/spec/compaction.md,
// decisions 6 and 17). settings.json's compaction block is every chat's
// default; a chat can differ through compaction.chat_set, a package event the
// builder never reads. It decides when desk compacts, never what a request holds.
//
// The check runs before every step, so it must not walk the whole history
// each time (invariant 5). The reply loop's cached view only grows until the
// cache replaces it, so each view array keeps its facts, and a step folds in
// only the events added since. "Newest" is by thread order (order.ts), so a
// copy that received events out of order agrees with the chat's home.
import { providerOf } from "../llm/providers.ts";
import { compareEvents, threadOrder } from "../loop/order.ts";
import type { EventData, StoredEvent } from "../types.ts";

export const CHAT_SET = "compaction.chat_set";

export type ChatSet = { auto?: boolean; flavour?: string };

// The events each fact comes from, and how many of the array are folded in.
type Fold = {
  seen: number;
  inOrder: boolean;
  created?: StoredEvent;
  modelChange?: StoredEvent;
  setAuto?: StoredEvent;
  setFlavour?: StoredEvent;
  compactionOrUndo?: StoredEvent;
};

// model and provider: as threadSettings and threadProvider give them. auto and
// flavour: the chat's own choice, left out when never set. undone: the newest
// compaction was undone since. ordered: the view in thread order.
export type ChatFacts = { kind?: string; provider: string; model: string; auto?: boolean; flavour?: string; undone: boolean; ordered: StoredEvent[] };

const folds = new WeakMap<StoredEvent[], Fold>();

const isNewer = (event: StoredEvent, than: StoredEvent | undefined) => than === undefined || compareEvents(event, than) > 0;

function foldIn(fold: Fold, view: StoredEvent[], index: number) {
  const event = view[index]!;
  if (index > 0 && compareEvents(view[index - 1]!, event) > 0) fold.inOrder = false;
  // The view's first thread.created pins the chat, as threadSettings reads it.
  const isFirstCreated = event.type === "thread.created" && (fold.created === undefined || compareEvents(event, fold.created) < 0);
  if (isFirstCreated) fold.created = event;
  if (event.type === "thread.model_changed" && isNewer(event, fold.modelChange)) fold.modelChange = event;
  const isCompactionOrUndo = event.type === "context.compacted" || event.type === "context.compaction_undone";
  if (isCompactionOrUndo && isNewer(event, fold.compactionOrUndo)) fold.compactionOrUndo = event;
  if (event.type !== CHAT_SET) return;
  const set = event.data as ChatSet;
  if (set.auto !== undefined && isNewer(event, fold.setAuto)) fold.setAuto = event;
  if (set.flavour !== undefined && isNewer(event, fold.setFlavour)) fold.setFlavour = event;
}

// view: the chat's view as eventsOf gives it; it must only grow.
export function chatFacts(view: StoredEvent[]): ChatFacts {
  const fold = folds.get(view) ?? { seen: 0, inOrder: true };
  folds.set(view, fold);
  for (let index = fold.seen; index < view.length; index++) foldIn(fold, view, index);
  fold.seen = view.length;

  if (!fold.created) throw new Error("thread has no thread.created event");
  const created = fold.created.data as EventData["thread.created"];
  const changedTo = (fold.modelChange?.data as EventData["thread.model_changed"] | undefined)?.model;
  return {
    kind: created.kind,
    provider: providerOf(created),
    model: changedTo ?? created.model,
    auto: (fold.setAuto?.data as ChatSet | undefined)?.auto,
    flavour: (fold.setFlavour?.data as ChatSet | undefined)?.flavour,
    undone: fold.compactionOrUndo?.type === "context.compaction_undone",
    ordered: fold.inOrder ? view : threadOrder(view),
  };
}
