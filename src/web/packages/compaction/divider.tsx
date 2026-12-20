// How compactions show in the timeline (docs/spec/compaction.md, decisions 10
// and 12): a thin divider where the summary went in, which opens to it as
// plain text, never HTML; a "Condensed up to here" line where /compact N%
// cut; and a muted row when a compaction failed. Messages above a divider
// look as they always did: the log is the truth, the divider says what the
// model sees.
import { useContext, useState, type MouseEvent } from "react";
import { summaryText } from "../../../loop/compacted.ts";
import { conversationOrder } from "../../../loop/request.ts";
import { costOf, isLongPrompt, priceOf } from "../../../llm/prices.ts";
import type { EventData, StoredEvent, Usage } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { WithActions } from "../../hover-actions.tsx";
import { CopyButton } from "../../markdown.tsx";
import { modelValue, useModels } from "../../models.ts";
import { contributionsOf, Slot, type EventActionProps, type MessageRendererProps } from "../../slots.tsx";
import { openThreadFrom, TabThreadContext } from "../../store.ts";
import { formatTokens } from "../yolo/info.ts";
import { startCompact } from "./commands.ts";
import "./divider.css";

type Compacted = EventData["context.compacted"];

function costText(provider: string | undefined, model: string, usage: Usage): string {
  const price = priceOf(provider ?? "anthropic", model);
  if (!price) return "";
  const dollars = costOf(price, usage, isLongPrompt(price, usage));
  return dollars < 0.01 ? "under $0.01" : `$${dollars.toFixed(2)}`;
}

function isUndone(events: StoredEvent[], id: string): boolean {
  return events.some((each) => each.type === "context.compaction_undone" && (each.data as EventData["context.compaction_undone"]).compaction === id);
}

function isRedacted(events: StoredEvent[], id: string): boolean {
  return events.some((each) => each.type === "event.redacted" && (each.data as EventData["event.redacted"]).target === id);
}

// The owner's messages each compaction condensed: those after the cut of the
// compaction in force when it was stored (one undone or redacted by then
// isn't) up to its own cut. Worked out once per list of events, as
// percentCuts is, rather than once per divider on every render.
const turnsOf = new WeakMap<StoredEvent[], Map<string, number>>();

function turnsCondensed(events: StoredEvent[]): Map<string, number> {
  let turns = turnsOf.get(events);
  if (turns) return turns;
  turns = new Map();
  const order = conversationOrder(events);
  const position = new Map(order.map((item, index) => [item.id, index]));
  // messagesUpTo[i]: the owner's messages among the first i + 1 items.
  const messagesUpTo: number[] = [];
  let messages = 0;
  for (const item of order) {
    if (item.type === "msg.user") messages++;
    messagesUpTo.push(messages);
  }
  const cutOf = (compaction: StoredEvent) => position.get((compaction.data as Compacted).through);
  const withdrawn = new Set<string>();
  const earlier: StoredEvent[] = [];
  for (const each of events) {
    if (each.type === "context.compaction_undone") withdrawn.add((each.data as EventData["context.compaction_undone"]).compaction);
    if (each.type === "event.redacted") withdrawn.add((each.data as EventData["event.redacted"]).target);
    if (each.type !== "context.compacted") continue;
    const inForce = earlier.findLast((compaction) => !withdrawn.has(compaction.id) && cutOf(compaction) !== undefined);
    const from = inForce ? messagesUpTo[cutOf(inForce)!]! : 0;
    const to = cutOf(each);
    turns.set(each.id, to === undefined ? 0 : Math.max(0, messagesUpTo[to]! - from));
    earlier.push(each);
  }
  turnsOf.set(events, turns);
  return turns;
}

// Branch from before is Branch from here on the reply that answered the
// cut's request: stored before the compaction, so the branch has the full history.
function replyAfterCut(events: StoredEvent[], through: string): StoredEvent | undefined {
  const cut = events.find((each) => each.id === through);
  if (cut?.type === "msg.assistant") return cut;
  return events.find((each) => each.type === "msg.assistant" && each.parent === through);
}

// A flavour's own words for what it did (compaction.flavour), if one has them.
function flavourWords(event: StoredEvent, events: StoredEvent[]): string | undefined {
  for (const each of contributionsOf("compaction.flavour")) {
    const words = typeof each.divider === "function" ? (each.divider(event, events) as string | undefined) : undefined;
    if (words) return words;
  }
  return undefined;
}

function CompactionDivider({ event, events }: MessageRendererProps) {
  const data = event.data as Compacted;
  const tab = useContext(TabThreadContext) ?? event.thread;
  const models = useModels();
  const [error, setError] = useState<string | null>(null);
  const undone = isUndone(events, event.id);
  const redacted = isRedacted(events, event.id);

  const modelName = models.find((model) => modelValue(model) === modelValue({ id: data.model, provider: data.provider }))?.name ?? data.model;
  let what = flavourWords(event, events) ?? (data.percent === undefined ? "Compacted" : `Compacted the oldest ${data.percent}%`);
  if (undone) what += ", then undone";
  const parts = [what];
  if (data.percent !== undefined) {
    const turns = turnsCondensed(events).get(event.id) ?? 0;
    parts.push(turns === 1 ? "1 turn" : `${turns} turns`);
  }
  parts.push(`${formatTokens(data.tokens.before)} → ≈${formatTokens(data.tokens.after)} tokens`);
  if (data.by === "auto") parts.push("auto");
  parts.push(modelName);
  const cost = costText(data.provider, data.model, data.usage);
  if (cost) parts.push(cost);

  async function run(step: () => Promise<void>) {
    setError(null);
    try {
      await step();
    } catch (err) {
      setError(String(err));
    }
  }
  const undo = () => run(() => postJson(`/api/threads/${tab}/compact/undo`, { compaction: event.id }));
  const reply = replyAfterCut(events, data.through);
  const branchFromBefore = (e: MouseEvent) =>
    run(async () => {
      const made = await postJson(`/api/threads/${tab}/branch`, { at: reply!.id, how: "after", clientId: crypto.randomUUID() });
      openThreadFrom({ from: tab, thread: made.thread, beside: e.metaKey || e.ctrlKey });
    });

  const summary = summaryText(data.content);
  const kept = data.percent === undefined ? "The reply above and everything after it are kept word for word." : "Everything after “Condensed up to here” is kept word for word.";
  const actions = (
    <>
      {!undone && !redacted && <button onClick={() => void undo()}>Undo compaction</button>}
      {reply && <button title="Start a branch with the full history from before this compaction; files stay as they are. This chat stays as it is." onClick={(e) => void branchFromBefore(e)}>Branch from before</button>}
      {!redacted && <CopyButton text={summary} />}
      <Slot name="event.action" props={{ event, events }} />
      {error && <p className="error">{error}</p>}
    </>
  );
  return (
    <WithActions className="msg compaction-divider" actions={actions}>
      <details data-compaction={event.id}>
        <summary>{parts.join(" · ")}</summary>
        {redacted ? (
          <p className="notice">The summary was redacted. The chat sends its full history until you compact again.</p>
        ) : (
          <div className="compaction-summary">{summary}</div>
        )}
        {data.instructions && !redacted && <p className="notice">Focus: {data.instructions}</p>}
        {data.prepared && <p className="notice">Prepared in the background.</p>}
        <p className="notice">{undone ? "Undone: the chat sends what it would have without this summary." : kept}</p>
      </details>
    </WithActions>
  );
}

function CompactionFailed({ event, store }: MessageRendererProps) {
  const data = event.data as EventData["context.compaction_failed"];
  const tab = useContext(TabThreadContext) ?? event.thread;
  const [error, setError] = useState<string | null>(null);
  async function tryAgain() {
    setError(null);
    try {
      await startCompact(store, tab, { focus: "" });
    } catch (err) {
      setError(String(err));
    }
  }
  return (
    <div className="msg compaction-failed">
      Couldn't compact: {data.reason} · <button onClick={() => void tryAgain()}>Try again</button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

// The cut of each /compact N% that is still in force, by the item it ends
// on, worked out once per list of events rather than once per row.
const cutsOf = new WeakMap<StoredEvent[], Map<string, string>>();

function percentCuts(events: StoredEvent[]): Map<string, string> {
  let cuts = cutsOf.get(events);
  if (cuts) return cuts;
  cuts = new Map();
  for (const each of events) {
    const data = each.data as Compacted;
    const isPercent = each.type === "context.compacted" && data.percent !== undefined;
    if (isPercent && !isUndone(events, each.id)) cuts.set(data.through, each.id);
  }
  cutsOf.set(events, cuts);
  return cuts;
}

function MarkButton({ compaction, children }: { compaction: string; children: string }) {
  function goToDivider(e: MouseEvent<HTMLButtonElement>) {
    const divider = e.currentTarget.closest(".messages")?.querySelector(`[data-compaction="${compaction}"]`);
    divider?.scrollIntoView({ block: "center" });
  }
  return <button className="notice condensed-mark" onClick={goToDivider}>{children}</button>;
}

// Under the last item a /compact N% condensed, so the owner sees where the
// kept part begins. A click goes to its divider.
function CondensedMark({ event, events }: EventActionProps) {
  const compaction = percentCuts(events).get(event.id);
  // A tool's result is marked by CondensedAtStep, which always shows.
  if (!compaction || event.type === "tool.ended") return null;
  return <MarkButton compaction={compaction}>Condensed up to here</MarkButton>;
}

// A cut at a tool's result, the usual cut inside a tool loop, has no row of
// its own: the steps fold into one line, and a step's actions show only
// when it is unfolded. So the mark goes under the steps, naming the step.
function CondensedAtStep({ event, events }: MessageRendererProps) {
  const compaction = percentCuts(events).get(event.id);
  if (!compaction) return null;
  const callId = (event.data as EventData["tool.ended"]).callId;
  const started = events.find((each) => each.type === "tool.started" && (each.data as EventData["tool.started"]).callId === callId);
  const title = (started?.data as EventData["tool.started"] | undefined)?.title;
  const words = title ? `Condensed up to here: through “${title}”, in the steps above` : "Condensed up to here, in the steps above";
  return (
    <div className="msg">
      <MarkButton compaction={compaction}>{words}</MarkButton>
    </div>
  );
}

export const dividerRenderers = [
  { type: "context.compacted", render: CompactionDivider },
  { type: "context.compaction_failed", render: CompactionFailed },
  { type: "tool.ended", render: CondensedAtStep },
];
export const condensedMark = { render: CondensedMark };
