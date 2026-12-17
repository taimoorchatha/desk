// The timeline's line where YOLO turned on or off, with fixed words per cause
// (docs/spec/yolo.md, "The UI"). Turned off, it can list what changed meanwhile.
import type { EventData, StoredEvent } from "../../../types.ts";
import { threadOrder } from "../../../loop/order.ts";
import { yoloState } from "../../../yolo/state.ts";
import type { MessageRendererProps } from "../../slots.tsx";
import { ChangedFiles } from "./changed-files.tsx";
import { formatTokens, useYoloInfo } from "./info.ts";
import { RewindBeforeYolo } from "./rewind-before.tsx";

type Change = EventData["perm.mode_changed"];

// The first snapshot taken after the event `from` and before the index `until`.
function firstCheckpoint(events: StoredEvent[], from: string, until: number): StoredEvent | undefined {
  const start = events.findIndex((event) => event.id === from);
  return events.slice(start + 1, until).find((event) => event.type === "checkpoint.created");
}

function ClosedText({ thread }: { thread: string }) {
  const minutes = useYoloInfo(thread).setting?.offAfterClosedMinutes;
  if (minutes === undefined) return <>YOLO off: the chat was closed.</>;
  return <>YOLO off: the chat was closed for {minutes} minutes.</>;
}

function offText(thread: string, data: Change, spent: number, cap: number) {
  if (data.by === "closed") return <ClosedText thread={thread} />;
  if (data.by === "cap") return `YOLO off: the spending cap was reached (${formatTokens(spent)} of ${formatTokens(cap)} tokens).`;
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
        {offText(event.thread, data, before.spent, before.cap)}
        {checkpoint && <> <ChangedFiles thread={event.thread} checkpoint={checkpoint.id} /></>}
      </div>
    );
  }
  // Only the event that began the session can take the chat back to before it.
  const beganSession = before.mode === "default";
  const sessionEnd = events.findIndex((each, i) => i > at && each.type === "perm.mode_changed" && (each.data as Change).mode === "default");
  const checkpoint = beganSession ? firstCheckpoint(events, event.id, sessionEnd === -1 ? events.length : sessionEnd) : undefined;
  const network = data.mode === "yolo_network" ? "on" : "off";
  const cap = formatTokens(data.capTokens ?? before.cap);
  return (
    <div className="msg notice">
      YOLO on, network {network}, {data.pinned ? "pinned" : "until closed"} · cap {cap} tokens. By you.
      {checkpoint && <RewindBeforeYolo thread={event.thread} checkpoint={checkpoint.id} />}
    </div>
  );
}
