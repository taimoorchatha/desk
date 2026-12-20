// Chats talking to chats, in view (docs/spec/chats.md). The server side is
// src/peers/; this package only reads events and calls the peers routes.
import { definePackage } from "../../slots.tsx";
import { PeerApproval } from "./cards.tsx";
import { ClaimMarks } from "./claims.tsx";
import { ChainStop, PeerHeader, ThreadMark } from "./marks.tsx";
import { PeerBubble, PeerStep, PeerWaiting, SystemNote } from "./messages.tsx";
import { PeerSetting } from "./settings.tsx";

export const peers = definePackage({
  id: "peers",
  slots: {
    "message.renderer": [
      { type: "msg.user", render: PeerBubble },
      { type: "peer.pending", render: PeerWaiting },
      { type: "perm.asked", render: PeerApproval },
      { type: "msg.system", render: SystemNote },
    ],
    "tool.renderer": [
      { name: "ask_chat", render: PeerStep },
      { name: "send_to_chat", render: PeerStep },
    ],
    "thread.mark": { render: ThreadMark },
    "chat.header": [{ render: PeerHeader }, { render: ClaimMarks }],
    "settings.section": { id: "peers", title: "Work requested by another chat", group: "Chats", guardRail: true, render: PeerSetting },
    "composer.action": { render: ChainStop },
  },
});
