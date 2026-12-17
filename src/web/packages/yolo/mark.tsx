// Beside a chat's title in the sidebar while it is in YOLO.
import { useSyncExternalStore } from "react";
import type { EventData, PermMode, StoredEvent } from "../../../types.ts";
import type { ThreadMarkProps } from "../../slots.tsx";
import { useStore } from "../../store.ts";

// The latest change is the chat's mode, which is all a mark needs: no fold of
// the whole log for every row on every event.
function latestMode(events: StoredEvent[]): PermMode {
  const latest = events.findLast((event) => event.type === "perm.mode_changed");
  return (latest?.data as EventData["perm.mode_changed"] | undefined)?.mode ?? "default";
}

export function YoloMark({ thread }: ThreadMarkProps) {
  const store = useStore();
  const snapshot = () => latestMode(store.get().events.get(thread) ?? []);
  const mode = useSyncExternalStore((fn) => store.subscribe(`thread:${thread}`, fn), snapshot, snapshot);
  if (mode === "default") return null;
  return <span className="peer-mark yolo-mark" title="This chat is in YOLO mode">{mode === "yolo" ? "YOLO" : "YOLO+net"}</span>;
}
