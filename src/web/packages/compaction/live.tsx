// The live row while a compaction is written, from the compaction.live frames,
// so every tab on the chat shows it, whoever started it.
import { useContext, useState } from "react";
import type { ComposerActionProps } from "../../slots.tsx";
import { StoreContext, useCompacting, type Store } from "../../store.ts";
import { formatTokens } from "../yolo/info.ts";
import { overShareOf, stopCompact } from "./commands.ts";

export function CompactingRow({ thread }: ComposerActionProps) {
  const store = useContext(StoreContext);
  if (!store) return null;
  return <LiveRow store={store} thread={thread} />;
}

function LiveRow({ store, thread }: { store: Store; thread: string }) {
  const before = useCompacting(store, thread);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (before === undefined) return null;

  async function stop() {
    setStopping(true);
    setError(null);
    try {
      await stopCompact(thread);
    } catch (err) {
      setError(String(err));
    }
    setStopping(false);
  }

  const share = overShareOf(thread);
  const what = share === undefined ? `Compacting ≈${formatTokens(before)} tokens…` : `Condensing the oldest ${share}%: the first turn alone is that long.`;
  return (
    <span className="compacting" role="status">
      {what}{" "}
      <button disabled={stopping} onClick={() => void stop()}>{stopping ? "Stopping…" : "Stop"}</button>
      {error && <span className="error"> {error}</span>}
    </span>
  );
}
