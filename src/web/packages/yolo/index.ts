// YOLO in the browser (docs/spec/yolo.md). The server side is src/http/yolo.ts
// and src/yolo/; this package only shows what they say and posts the owner's
// choice. Turned off, the picker and badge go, and the server side keeps working.
import { definePackage } from "../../slots.tsx";
import { YoloBadge } from "./badge.tsx";
import { YoloMark } from "./mark.tsx";
import { YoloNotice } from "./notices.tsx";
import { YoloPicker } from "./picker.tsx";

export const yolo = definePackage({
  id: "yolo",
  slots: {
    "composer.action": { render: YoloPicker },
    "chat.header": { render: YoloBadge },
    "thread.mark": { render: YoloMark },
    "message.renderer": { type: "perm.mode_changed", render: YoloNotice },
  },
});
