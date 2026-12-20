// Chat import in the browser (docs/spec/import.md, package IML): Settings,
// Import, and the Imported row and its list page. The readers, the job and
// the routes are the server's (src/import/, src/http/imports.ts); this
// package only shows them and asks.
import { definePackage } from "../../slots.tsx";
import { ImportedPage, ImportedRow } from "./imported.tsx";
import { ImportSection } from "./settings.tsx";

export const importChats = definePackage({
  id: "import",
  slots: {
    "settings.section": { render: ImportSection },
    "threads.footer": { render: ImportedRow },
    page: { path: "imported", render: ImportedPage },
  },
});
