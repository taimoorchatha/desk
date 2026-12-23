// Chat import in the browser (docs/spec/import.md, package IML): Settings,
// Import, the Imported mark on records in the thread list, and the record view, with its
// composer that continues a record in place (#127) or in a new chat, the
// record's messages above a chat that continues it in place, and the lines
// linking a record and the chats that continue it. The readers, the job and
// the routes are the server's (src/import/, src/http/imports.ts); this
// package only shows them and asks.
import { definePackage } from "../../slots.tsx";
import { ContinuesHeader } from "./continues.tsx";
import { InPlaceHistory } from "./in-place.tsx";
import { ImportedMark } from "./mark.tsx";
import { ImportedMessage } from "./message.tsx";
import { RecordPanel } from "./record.tsx";
import { ImportSection } from "./settings.tsx";

export const importChats = definePackage({
  id: "import",
  slots: {
    "settings.section": { id: "import", title: "Import", group: "Data", render: ImportSection },
    "thread.mark": { render: ImportedMark },
    panel: { kind: "record", render: RecordPanel },
    "message.renderer": { type: "import.message", render: ImportedMessage },
    "chat.header": { render: ContinuesHeader },
    "chat.before": { render: InPlaceHistory },
  },
});
