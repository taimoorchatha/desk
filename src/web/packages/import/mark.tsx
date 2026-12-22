// "Imported" beside a record's title in the thread list, where records mix
// in with the chats (docs/spec/import.md, decision 9). A thread's kind is
// fixed when it is created, so the mark never changes.
import type { ThreadMarkProps } from "../../slots.tsx";
import { useStore } from "../../store.ts";

export function ImportedMark({ thread }: ThreadMarkProps) {
  const store = useStore();
  const summary = store.get().threads.get(thread);
  if (summary?.kind !== "imported") return null;
  return <span className="peer-mark imported-mark" title="A record of a chat imported from elsewhere">Imported</span>;
}
