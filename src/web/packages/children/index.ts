// Chats under chats, in view (docs/spec/child-chats.md). The sidebar's nesting
// is the threads package's, drawn from this package's tree; the server side is
// src/children/.
import { definePackage } from "../../slots.tsx";
import { ReadChatCard, StartChatCard, WaitingAsk } from "./cards.tsx";
import { ChildHeader } from "./header.tsx";
import { ParentTask } from "./task.tsx";
import "./children.css";

export const children = definePackage({
  id: "children",
  slots: {
    "chat.header": { render: ChildHeader },
    "message.renderer": [
      { type: "msg.user", render: ParentTask },
      { type: "tool.started", render: WaitingAsk },
    ],
    "tool.renderer": [
      { name: "start_chat", render: StartChatCard },
      { name: "read_chat", render: ReadChatCard },
    ],
  },
});
