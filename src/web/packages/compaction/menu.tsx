// The meter is also a button: its short menu compacts now, or condenses only
// the oldest share (docs/spec/compaction.md, decisions 7 and 15).
import { useContext, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { Slot } from "../../slots.tsx";
import { StoreContext } from "../../store.ts";
import { AutoCompactionSwitch } from "./chat.tsx";
import { compactHint, startCompact } from "./commands.ts";
import { openContinue } from "./continue.tsx";

const SHARES = [10, 20, 30, 40, 50, 60, 70, 80, 90];

type Props = { thread: string; hover: string; level?: string; children: ReactNode };

export function MeterMenu({ thread, hover, level, children }: Props) {
  // Read only once the menu opens, so the meter renders without a store in tests.
  const store = useContext(StoreContext);
  const [open, setOpen] = useState(false);
  const [percent, setPercent] = useState(50);
  const [error, setError] = useState<string | null>(null);

  // The menu closes as the compaction starts: the live row shows it from there.
  async function compact(share?: number) {
    if (!store) return;
    setOpen(false);
    setError(null);
    try {
      await startCompact(store, thread, { percent: share, focus: "" });
    } catch (err) {
      setError(String(err));
      setOpen(true);
    }
  }

  function closeOnEsc(e: KeyboardEvent) {
    if (e.key === "Escape") setOpen(false);
  }
  // Focus moving out of the menu closes it, as a click elsewhere does.
  function closeOnLeave(e: FocusEvent<HTMLSpanElement>) {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false);
  }

  return (
    <span className="context-meter-menu" onKeyDown={closeOnEsc} onBlur={closeOnLeave}>
      <button className="context-meter" data-level={level} title={hover} aria-label={hover} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {children}
      </button>
      {open && store && (
        <div className="compact-menu" role="menu">
          <button role="menuitem" onClick={() => void compact()}>Compact now</button>
          <span className="compact-oldest">
            <button role="menuitem" onClick={() => void compact(percent)}>Compact the oldest</button>
            <select aria-label="Share to condense" value={percent} onChange={(e) => setPercent(Number(e.target.value))}>
              {SHARES.map((share) => <option key={share} value={share}>{share}%</option>)}
            </select>
          </span>
          <AutoCompactionSwitch thread={thread} />
          <Slot name="compaction.flavour" props={{ thread, close: () => setOpen(false) }} />
          <button role="menuitem" onClick={() => { setOpen(false); openContinue(thread); }}>Continue in a new chat with a summary</button>
          <p className="compact-hint">{compactHint(store.viewOf(thread), `${percent}%`)}</p>
          {error && <p className="error">{error}</p>}
        </div>
      )}
    </span>
  );
}
