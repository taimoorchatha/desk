// What a chat needs from the owner, in view (issue #140): the gold mark and
// its next step, and the browser notifications. The state is need.ts, which
// every "needs you" mark reads; the server side is src/needs-you/.
import { definePackage } from "../../slots.tsx";
import { NeedMark, ThreadNeedMark } from "./mark.tsx";
import { NeedsYouNotifier, NotificationsSection } from "./notify.tsx";

export const needsYou = definePackage({
  id: "needs-you",
  slots: {
    "thread.mark": { render: NeedMark },
    "thread.need": { render: ThreadNeedMark },
    "settings.section": { id: "notifications", title: "Notifications", group: "Chats", render: NotificationsSection },
    status: { render: NeedsYouNotifier },
  },
});
