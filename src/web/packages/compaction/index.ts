// The context meter beside each composer (docs/spec/compaction.md, decision 7).
// It only reads events the page already holds; turned off, nothing else changes.
import { definePackage } from "../../slots.tsx";
import { ContextMeter } from "./meter.tsx";

export const compaction = definePackage({
  id: "compaction",
  slots: { "composer.action": { render: ContextMeter } },
});
