// Activity: what the machine is doing and what the chats cost
// (docs/spec/pool.md, "Activity"). It reads the pool.state frame, the page's
// copy of the log and GET /api/activity. Turned off, desk keeps sampling.
import { definePackage } from "../../slots.tsx";
import { ActivityPage } from "./page.tsx";

export const activity = definePackage({
  id: "activity",
  slots: {
    page: { path: "activity", render: ActivityPage },
    command: { id: "activity.open", title: "Open Activity", run: async () => void (location.hash = "activity") },
  },
});
