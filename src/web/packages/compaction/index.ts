// Long chats (docs/spec/compaction.md): the context meter beside each composer,
// its menu and /compact, the live row while a compaction is written, and the
// timeline's dividers, Continue in a new chat with a summary, and Settings →
// Long chats. It only reads events the page already holds, and posts to
// desk's compaction routes; turned off, nothing else changes, and a chat
// already compacted still sends its summary.
//
// compaction.flavour: a flavour's face in the page (decision 18), one
// contribution each. `id` and `label` add it to Settings → Long chats' "How to
// condense"; `render` adds rows to the meter's menu, given {thread, close};
// `hover(events)` adds lines to the meter's hover; `divider(event, events)`
// names what a compaction did, in place of "Compacted", or says nothing.
import { definePackage } from "../../slots.tsx";
import { AutoCompactionHeader } from "./chat.tsx";
import { compactCommand } from "./commands.ts";
import { ContinueHeader, continuedNoteRenderer } from "./continue.tsx";
import { condensedMark, dividerRenderers } from "./divider.tsx";
import { CompactingRow } from "./live.tsx";
import { ContextMeter } from "./meter.tsx";
import { overflowRenderer } from "./overflow.tsx";
import { LongChatsSection } from "./settings.tsx";

export const compaction = definePackage({
  id: "compaction",
  defines: { "compaction.flavour": { kind: "many" } },
  slots: {
    command: compactCommand,
    "chat.header": [{ render: AutoCompactionHeader }, { render: ContinueHeader }],
    "composer.action": [{ render: CompactingRow }, { render: ContextMeter }],
    "message.renderer": [...dividerRenderers, overflowRenderer, continuedNoteRenderer],
    "event.action": condensedMark,
    "settings.section": { id: "long-chats", title: "Long chats", group: "Chats", render: LongChatsSection },
  },
});
