// Chat import in the browser (docs/spec/import.md, package IML): Settings,
// Import, the Imported row and its list page, and the record view, with its
// composer that continues a record in a new chat, and the lines linking a
// record and the chats that continue it. The readers, the job and
// the routes are the server's (src/import/, src/http/imports.ts); this
// package only shows them and asks.
import { definePackage } from "../../slots.tsx";
import { ContinuesHeader } from "./continues.tsx";
import { ImportedPage, ImportedRow } from "./imported.tsx";
import { ImportedMessage } from "./message.tsx";
import { RecordPanel } from "./record.tsx";
import { ImportSection } from "./settings.tsx";

export const importChats = definePackage({
  id: "import",
  slots: {
    "settings.section": { id: "import", title: "Import", group: "Data", render: ImportSection },
    "threads.footer": { render: ImportedRow },
    page: { path: "imported", render: ImportedPage },
    panel: { kind: "record", render: RecordPanel },
    "message.renderer": { type: "import.message", render: ImportedMessage },
    "chat.header": { render: ContinuesHeader },
  },
});
