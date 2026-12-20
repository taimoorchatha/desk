// Saved memories' page in Settings (docs/spec/memory.md, decision 10). The
// server side is src/memory/ and src/http/memory.ts.
import { definePackage } from "../../slots.tsx";
import { MemorySection } from "./settings.tsx";

export const memory = definePackage({
  id: "memory",
  slots: { "settings.section": { id: "memory", title: "Memory", group: "Chats", guardRail: true, render: MemorySection } },
});
