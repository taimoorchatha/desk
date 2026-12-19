// Under a message that a topic forked after: its chip, a click away from the topic.
import { useContext, useSyncExternalStore } from "react";
import type { EventActionProps } from "../../slots.tsx";
import { openThreadFrom, TabThreadContext, useStore } from "../../store.ts";
import { chipsAt } from "./chips.ts";
import { showPanel } from "./state.ts";

export function TopicChips({ event }: EventActionProps) {
  const store = useStore();
  const tab = useContext(TabThreadContext);
  const chat = store.get().threads.get(tab ?? "")?.chat ?? tab ?? "";
  const subscribe = (fn: () => void) => {
    const unsubscribes = [store.subscribe(`thread:${tab}`, fn), store.subscribe(`chat:${chat}`, fn)];
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  };
  // A string, so a chat's other events never re-render a row with no chips.
  const snapshot = () => JSON.stringify(tab ? chipsAt(store, tab, event.id) : []);
  const chips: ReturnType<typeof chipsAt> = JSON.parse(useSyncExternalStore(subscribe, snapshot, snapshot));
  if (!tab) return null;
  // How a selection in this message finds its event and chat (selection.ts).
  const mark = <span key="btw-mark" hidden data-btw-event={event.id} data-btw-tab={tab} />;
  return [mark, ...chips.map((chip) => (
    <button key={chip.label} className="tangent-chip" onClick={() => (chip.topic ? showPanel(tab, { topic: chip.topic, focus: true }) : openThreadFrom({ from: tab, thread: chip.branch!, beside: false }))}>
      ↳ {chip.label}
    </button>
  ))];
}
