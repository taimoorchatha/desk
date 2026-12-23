// The timeline's line where YOLO turned on or off, with fixed words per cause
// (docs/spec/yolo.md, "The UI"). Turned off, it can list what changed meanwhile.
import type { EventData, StoredEvent } from "../../../types.ts";
import { threadOrder } from "../../../loop/order.ts";
import { yoloState } from "../../../yolo/state.ts";
import type { MessageRendererProps } from "../../slots.tsx";
import { ChangedFiles } from "./changed-files.tsx";
import { capText, formatTokens } from "./info.ts";
import { RewindBeforeYolo } from "./rewind-before.tsx";

type Change = EventData["perm.mode_changed"];

// The first snapshot taken after the event `from` and before the index `until`.
function firstCheckpoint(events: StoredEvent[], from: string, until: number): StoredEvent | undefined {
  const start = events.findIndex((event) => event.id === from);
  return events.slice(start + 1, until).find((event) => event.type === "checkpoint.created");
}

// Events from before the grace period was recorded say no number.
function closedText(minutes: number | undefined): string {
  if (minutes === undefined) return "YOLO off: the chat was closed.";
  return `YOLO off: the chat was closed for ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
}

function offText(data: Change, spent: number, cap: number, unit?: "turns") {
  if (data.by === "closed") return closedText(data.minutes);
  if (data.by === "cap") return `YOLO off: the spending cap was reached (${capText(spent, cap, unit)}).`;
  // /api/yolo doesn't say the owner's minFreeGB, so the number isn't repeated here.
  if (data.by === "disk") return "YOLO off: the disk is running low.";
  if (data.by === "moved") return "YOLO off: this chat moved to another folder.";
  return "YOLO off. By you.";
}

export function YoloNotice({ event, events: shown }: MessageRendererProps) {
  const data = event.data as Change;
  // `shown` is in display order, which can put a message stored mid-reply above
  // a checkpoint it came after. What came before YOLO is a question of stored order.
  const events = threadOrder(shown);
  const at = events.findIndex((each) => each.id === event.id);
  const before = yoloState(events.slice(0, at));
  if (data.mode === "default") {
    const checkpoint = before.since ? firstCheckpoint(events, before.since, at) : undefined;
    return (
      <div className="msg notice">
        {offText(data, before.spent, before.cap, before.unit)}
        {checkpoint && <> <ChangedFiles thread={event.thread} checkpoint={checkpoint.id} /></>}
      </div>
    );
  }
  // Only the event that began the session can take the chat back to before it.
  const beganSession = before.mode === "default";
  const sessionEnd = events.findIndex((each, i) => i > at && each.type === "perm.mode_changed" && (each.data as Change).mode === "default");
  const checkpoint = beganSession ? firstCheckpoint(events, event.id, sessionEnd === -1 ? events.length : sessionEnd) : undefined;
  const network = data.mode === "yolo_network" ? "on" : "off";
  const cap = data.capTurns !== undefined ? `${data.capTurns} turns` : `${formatTokens(data.capTokens ?? before.cap)} tokens`;
  return (
    <div className="msg notice">
      YOLO on, network {network}, {data.pinned ? "pinned" : "until closed"} · cap {cap}. By you.
      {checkpoint && <RewindBeforeYolo thread={event.thread} checkpoint={checkpoint.id} />}
    </div>
  );
}
