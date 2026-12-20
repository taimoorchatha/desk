// Long chats (docs/spec/compaction.md): the context meter beside each composer,
// its menu and /compact, the live row while a compaction is written, and the
// timeline's dividers. It only reads events the page already holds, and posts
// to desk's compaction routes; turned off, nothing else changes, and a chat
// already compacted still sends its summary.
import { definePackage } from "../../slots.tsx";
import { AutoCompactionHeader } from "./chat.tsx";
import { compactCommand } from "./commands.ts";
import { condensedMark, dividerRenderers } from "./divider.tsx";
import { CompactingRow } from "./live.tsx";
import { ContextMeter } from "./meter.tsx";
import { overflowRenderer } from "./overflow.tsx";

export const compaction = definePackage({
  id: "compaction",
  slots: {
    command: compactCommand,
    "chat.header": { render: AutoCompactionHeader },
    "composer.action": [{ render: CompactingRow }, { render: ContextMeter }],
    "message.renderer": [...dividerRenderers, overflowRenderer],
    "event.action": condensedMark,
  },
});
