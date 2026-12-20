// Chats under chats, in view (docs/spec/child-chats.md). The sidebar's nesting
// is the threads package's, drawn from this package's tree; the server side is
// src/children/.
import { definePackage } from "../../slots.tsx";
import { ReadChatCard, StartChatCard, WaitingAsk } from "./cards.tsx";
import { FinishedMark, SeenWhenOpen, TriagedLine } from "./finished.tsx";
import { ChildHeader } from "./header.tsx";
import { FinishNotifier, NotifySwitch } from "./notify.tsx";
import { ParentTask } from "./task.tsx";
import "./children.css";

export const children = definePackage({
  id: "children",
  slots: {
    "chat.header": [{ render: ChildHeader }, { render: SeenWhenOpen }],
    "message.renderer": [
      { type: "msg.user", render: ParentTask },
      { type: "tool.started", render: WaitingAsk },
      { type: "child.triaged", render: TriagedLine },
    ],
    "tool.renderer": [
      { name: "start_chat", render: StartChatCard },
      { name: "read_chat", render: ReadChatCard },
    ],
    "thread.mark": { render: FinishedMark },
    "settings.section": { id: "children", title: "Chats under chats", group: "Chats", render: NotifySwitch },
    status: { render: FinishNotifier },
  },
});
