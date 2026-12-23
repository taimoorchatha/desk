// Above a chat in YOLO: what is on, how much of the cap is spent, and the
// buttons to turn it off or pin it. Amber for YOLO, red when commands can also
// reach the network or the chat works in desk's own source. Off works mid-reply and applies from the next call.
import { useState } from "react";
import type { EventData, PermMode, StoredEvent } from "../../../types.ts";
import { sinceWorkspaceChange } from "../../../workspace/current.ts";
import { yoloState } from "../../../yolo/state.ts";
import { postJson } from "../../api.ts";
import type { ChatHeaderProps } from "../../slots.tsx";
import { useStore, useThread } from "../../store.ts";
import { capText, useYoloInfo } from "./info.ts";
import "./yolo.css";

// "Always allow network in this chat" lets network run unasked, as YOLO + network does.
function allowsNetwork(event: StoredEvent): boolean {
  if (event.type !== "perm.rule") return false;
  const { rule } = event.data as EventData["perm.rule"];
  return rule.tool === "run_command" && rule.match === "network" && rule.effect === "allow";
}

type ActiveProps = { thread: string; mode: PermMode; pinned: boolean; spent: number; cap: number; unit?: "turns"; events: StoredEvent[] };

function ActiveBadge({ thread, mode, pinned, spent, cap, unit, events }: ActiveProps) {
  const info = useYoloInfo(thread);
  const [error, setError] = useState<string | null>(null);
  async function post(body: { mode: PermMode; pinned?: boolean; from?: PermMode }) {
    try {
      await postJson(`/api/threads/${thread}/yolo`, body);
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  }
  const off = <button className="link" onClick={() => void post({ mode: "default" })}>Off</button>;
  const problem = info.setting?.available === false ? (info.setting.reason ?? "YOLO is turned off") : info.folderReason;
  if (problem) return <div className="banner yolo-badge yolo-paused">YOLO paused: {problem}. {off}</div>;

  const networkAlways = sinceWorkspaceChange(events).some(allowsNetwork);
  let label = "YOLO";
  if (mode === "yolo_network") label = "YOLO + network";
  else if (networkAlways) label = "YOLO + network (always for this chat)";
  // The owner's yolo.inDevCheckout: nobody watches a model edit the code desk runs.
  if (info.inOwnSource) label = `${label} in desk's own source`;
  const isRed = mode === "yolo_network" || networkAlways || info.inOwnSource === true;
  const pin = <button className="link" onClick={() => void post({ mode, pinned: !pinned, from: mode })}>{pinned ? "Unpin" : "Pin"}</button>;
  return (
    <div className={isRed ? "banner danger yolo-badge" : "banner yolo-badge"}>
      <strong>{label}</strong> · {capText(spent, cap, unit)} · {pinned ? "pinned" : "until closed"}
      {info.setting?.riskCheck === false && " · no risk check"} {off} {pin}
      {error && <span className="error"> {error}</span>}
    </div>
  );
}

// Only a chat in YOLO asks desk anything, so a chat that never used it costs nothing.
export function YoloBadge({ thread }: ChatHeaderProps) {
  const events = useThread(useStore(), thread);
  const now = yoloState(events);
  if (now.mode === "default") return null;
  return <ActiveBadge thread={thread} mode={now.mode} pinned={now.pinned} spent={now.spent} cap={now.cap} unit={now.unit} events={events} />;
}
