// "Imported" beside a record's title in the thread list, where records mix
// in with the chats (docs/spec/import.md, decision 9), and beside the chat
// that continues one in place, in its row (#127). Both are fixed when the
// thread is created, so the mark never changes.
import type { ThreadMarkProps } from "../../slots.tsx";
import { useStore } from "../../store.ts";

export function ImportedMark({ thread }: ThreadMarkProps) {
  const store = useStore();
  const summary = store.get().threads.get(thread);
  const isImported = summary?.kind === "imported" || summary?.inPlaceOf !== undefined;
  if (!isImported) return null;
  return <span className="peer-mark imported-mark" title="A record of a chat imported from elsewhere">Imported</span>;
}
