// The task a chat started it, as the child's first message: tagged with who
// gave it, and shown as the Markdown it is.
import type { EventData } from "../../../types.ts";
import { Markdown } from "../../markdown.tsx";
import type { MessageRendererProps } from "../../slots.tsx";
import { threadLabel, useStore } from "../../store.ts";

export function ParentTask({ event }: MessageRendererProps) {
  const store = useStore();
  const { from, text } = event.data as EventData["msg.user"];
  if (!from || !("parent" in from)) return null;
  const parent = from.parent.thread;
  return (
    <div className="msg child-task">
      <div className="child-from">
        Task from <a href={`#t-${parent}`}>{threadLabel(store.get(), parent) ?? parent}</a>
      </div>
      <Markdown text={text} />
    </div>
  );
}
