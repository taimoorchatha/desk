// Observational memory in the browser (docs/spec/observational-memory.md,
// decisions 8 and 11). The observer, its notes and the condensing are the
// server's (src/observe/); this package only shows them, through desk's
// route (src/http/observe.ts), and asks. It plugs into compaction's meter,
// menu, divider and Settings as a flavour (compaction.flavour). Turned off
// (disabledPackages names "observe"), the server's flavour and its passes stop
// too (flavoursOn in src/compaction/flavours.ts), and a chat already
// condensed still sends its notes.
import { definePackage } from "../../slots.tsx";
import { dividerWords, hoverLines, OBSERVATIONAL, ObservationsMenu } from "./meter.tsx";
import { ObservationsHeader } from "./panel.tsx";
import { QuotingLine } from "./redact.tsx";
import { ObservationalSection } from "./settings.tsx";
import { SUGGESTED_SECTION, SuggestedSection } from "./suggested.tsx";

export const observe = definePackage({
  id: "observe",
  slots: {
    "compaction.flavour": { id: OBSERVATIONAL, label: "Observational memory", render: ObservationsMenu, hover: hoverLines, divider: dividerWords },
    "chat.header": { render: ObservationsHeader },
    "settings.section": [
      { id: "observational-memory", title: "Observational memory", group: "Chats", render: ObservationalSection },
      { id: SUGGESTED_SECTION, title: "Suggested memories", group: "Chats", render: SuggestedSection },
    ],
    "redact.card": { render: QuotingLine },
  },
});
