// What a chat needs from the owner, in view (issue #140): the gold mark and
// its next step. The state is need.ts, which every "needs you" mark reads;
// the server side is src/needs-you/.
import { definePackage } from "../../slots.tsx";
import { NeedMark } from "./mark.tsx";

export const needsYou = definePackage({
  id: "needs-you",
  slots: {
    "thread.mark": { render: NeedMark },
  },
});
