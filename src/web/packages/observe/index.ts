// Observational memory in the browser (docs/spec/observational-memory.md,
// decisions 8 and 11). The observer, its notes and the condensing are the
// server's (src/observe/); this package only shows them, through desk's
// route (src/http/observe.ts), and asks. Turned off, nothing else changes.
import { definePackage } from "../../slots.tsx";
import { QuotingLine } from "./redact.tsx";

export const observe = definePackage({
  id: "observe",
  slots: {
    "redact.card": { render: QuotingLine },
  },
});
