// One thread's chat: its messages in the order the model saw them, the reply
// being written, and the composer.
import { useEffect, useMemo, useRef, type UIEvent } from "react";
import { conversationOrder } from "../../../loop/request.ts";
import type { StoredEvent } from "../../../types.ts";
import { Markdown } from "../../markdown.tsx";
import { Slot, type ChatPanelProps } from "../../slots.tsx";
import { useLive, useThread, useThreads } from "../../store.ts";
import { Composer } from "./composer.tsx";

// A shell with several chats on screen says which one takes the caret when it appears.
export function Chat({ store, thread, autoFocus = true }: ChatPanelProps) {
  const events = useThread(store, thread);
  const running = useThreads(store).some((summary) => summary.id === thread && summary.running);
  const live = useLive(store, thread);
  const shown = useMemo(() => displayOrder(events), [events]);
  const bottom = useRef<HTMLDivElement>(null);
  // Measured on scroll, before new content arrives, so reading it after a render
  // tells whether the reader was at the bottom rather than whether they still are.
  const atBottom = useRef(true);
  function onScroll(e: UIEvent<HTMLDivElement>) {
    const view = e.currentTarget;
    atBottom.current = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
  }
  // Braces matter: newer browsers return a Promise from scrollIntoView, and an
  // effect that returns anything but a function crashes React on cleanup.
  useEffect(() => {
    if (!atBottom.current) return;
    bottom.current?.scrollIntoView({ block: "end" });
  }, [events.length, live?.text]);

  return (
    <>
      <Slot name="chat.header" props={{ thread }} />
      <div className="messages" onScroll={onScroll}>
        {shown.map((event) => (
          <Slot key={event.id} name="message.renderer" keyedBy={event.type} props={{ event, events: shown, store }} />
        ))}
        {live && (
          <div className="msg">
            <Markdown text={live.text} />
            <span className="caret" />
            {live.status && <div className="status">{live.status}</div>}
          </div>
        )}
        <div ref={bottom} />
      </div>
      <Composer store={store} thread={thread} running={running} events={events} autoFocus={autoFocus} />
    </>
  );
}

// Messages appear in the order the model saw them. Any other event follows the
// newest reply of its execution logged before it, so a notice stays with its
// reply; without one it follows everything logged before it. That is the
// earlier-logged event shown last, not the one logged last, because a reply can
// be shown above a message logged before it. Events that conversationOrder
// leaves out (such as a queued message) also land by log position.
export function displayOrder(events: StoredEvent[]): StoredEvent[] {
  const ordered = conversationOrder(events);
  const shownAt = new Map(ordered.map((event, index) => [event.id, index]));
  const leading: StoredEvent[] = [];
  const following = new Map<string, StoredEvent[]>();
  const newestReplyByExecution = new Map<string, string>();
  let lastShownIndex = -1;

  for (const event of events) {
    const executionId = (event.data as { executionId?: string } | null)?.executionId;
    const index = shownAt.get(event.id);
    if (index !== undefined) {
      lastShownIndex = Math.max(lastShownIndex, index);
      if (event.type === "msg.assistant" && executionId) newestReplyByExecution.set(executionId, event.id);
      continue;
    }
    const reply = executionId ? newestReplyByExecution.get(executionId) : undefined;
    const anchor = reply ?? ordered[lastShownIndex]?.id;
    if (!anchor) {
      leading.push(event);
      continue;
    }
    const after = following.get(anchor) ?? [];
    after.push(event);
    following.set(anchor, after);
  }
  return [...leading, ...ordered.flatMap((event) => [event, ...(following.get(event.id) ?? [])])];
}
