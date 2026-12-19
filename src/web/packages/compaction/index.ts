// Long chats (docs/spec/compaction.md): the context meter beside each composer,
// its menu and /compact, and the live row while a compaction is written. It
// only reads events the page already holds; turned off, nothing else changes.
import { definePackage } from "../../slots.tsx";
import { compactCommand } from "./commands.ts";
import { CompactingRow } from "./live.tsx";
import { ContextMeter } from "./meter.tsx";

export const compaction = definePackage({
  id: "compaction",
  slots: {
    command: compactCommand,
    "composer.action": [{ render: CompactingRow }, { render: ContextMeter }],
  },
});
