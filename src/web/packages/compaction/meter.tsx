import { threadOrder } from "../../../loop/order.ts";
import { threadProvider, threadSettings } from "../../../loop/request.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { modelValue, useModels } from "../../models.ts";
import { type ComposerActionProps, contributionsOf } from "../../slots.tsx";
import { formatTokens } from "../yolo/info.ts";
import { MeterMenu } from "./menu.tsx";
import "./meter.css";

// Automatic compaction starts at 80% of the window, never above 400,000 tokens
// (spec, "What the owner gets"). The meter turns amber a little before it.
const TRIGGER_SHARE = 0.8;
const TRIGGER_CEILING = 400_000;
const AMBER_FROM = 0.9;
const RING_RADIUS = 5;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

// The newest reply's whole request plus its output is where the next request
// starts. Null before the first reply, when there is nothing to read yet.
export function contextTokens(events: StoredEvent[]): number | null {
  const reply = events.findLast((event) => event.type === "msg.assistant");
  if (!reply) return null;
  const { input, output, cacheRead, cacheWrite } = (reply.data as EventData["msg.assistant"]).usage;
  return input + output + cacheRead + cacheWrite;
}

function isSideOrRecord(events: StoredEvent[]): boolean {
  const created = events.find((event) => event.type === "thread.created");
  const kind = (created?.data as EventData["thread.created"] | undefined)?.kind;
  return kind === "btw" || kind === "imported";
}

type Level = "ok" | "amber" | "red";

function levelOf(tokens: number, window: number): Level {
  if (tokens > window) return "red";
  const trigger = Math.min(window * TRIGGER_SHARE, TRIGGER_CEILING);
  return tokens >= trigger * AMBER_FROM ? "amber" : "ok";
}

// What each flavour adds to the hover (compaction.flavour), one line each.
function flavourLines(events: StoredEvent[]): string {
  const lines = contributionsOf("compaction.flavour").flatMap((each) => (typeof each.hover === "function" ? (each.hover(events) as string[]) : []));
  return lines.map((line) => `\n${line}`).join("");
}

export function ContextMeter({ thread, events: arrived }: ComposerActionProps) {
  const models = useModels();
  // The web store keeps arrival order; "newest reply" means thread order.
  const events = threadOrder(arrived);
  if (!events.some((event) => event.type === "thread.created")) return null;
  if (isSideOrRecord(events)) return null;
  const tokens = contextTokens(events);
  if (tokens === null) return null;

  const current = modelValue({ id: threadSettings(events).model, provider: threadProvider(events) });
  const window = models.find((model) => modelValue(model) === current)?.contextWindow ?? 0;
  const used = tokens.toLocaleString("en-US");
  if (window <= 0) {
    const hover = `Context: ${used} tokens, from the last reply. This model's window isn't known.${flavourLines(events)}`;
    return <MeterMenu thread={thread} hover={hover}>{formatTokens(tokens)}</MeterMenu>;
  }

  const share = tokens / window;
  const hover = `Context: ${used} of ${window.toLocaleString("en-US")} tokens, from the last reply.${flavourLines(events)}`;
  const filled = RING_LENGTH * Math.min(share, 1);
  return (
    <MeterMenu thread={thread} hover={hover} level={levelOf(tokens, window)}>
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
        <circle className="context-track" cx="6" cy="6" r={RING_RADIUS} />
        <circle className="context-fill" cx="6" cy="6" r={RING_RADIUS} strokeDasharray={`${filled} ${RING_LENGTH}`} transform="rotate(-90 6 6)" />
      </svg>
      {Math.round(share * 100)}%
    </MeterMenu>
  );
}
