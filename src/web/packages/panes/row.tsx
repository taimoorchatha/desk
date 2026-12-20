// One row of the list layout: a one-line header that is a disclosure button,
// and, when expanded, the same panel a pane shows. A folded row mounts no chat
// and no terminal.
import type { Ref } from "react";
import { useTabLabel } from "../../branch-labels.ts";
import { Slot } from "../../slots.tsx";
import type { Store } from "../../store.ts";
import { terminalName } from "./layout.ts";
import type { Row } from "./list.ts";

type Props = { store: Store; row: Row; expanded: boolean; onToggle: () => void; onFocus: () => void; nodeRef: Ref<HTMLElement> };

export function ListRow({ store, row, expanded, onToggle, onFocus, nodeRef }: Props) {
  const { key, item } = row;
  // A hook can't be skipped, so a terminal asks for the label of no thread and ignores it.
  const chatLabel = useTabLabel(store, item.kind === "chat" ? item.thread : "");
  const name = item.kind === "terminal" ? terminalName(item.folder) : "";
  const headId = `row-head-${key}`;
  const boxId = `row-box-${key}`;
  return (
    <section ref={nodeRef} className={expanded ? "list-row expanded" : "list-row"} data-row={key}>
      <div className="row-head">
        <button id={headId} className="row-toggle" aria-expanded={expanded} aria-controls={boxId} onClick={onToggle}>
          <span className="row-title">
            {item.kind === "chat" ? (chatLabel?.shown ?? "Loading…") : <Slot name="tab.label" keyedBy="terminal" props={{ id: item.id, folder: item.folder, name }} fallback={TerminalFolderName} />}
          </span>
        </button>
      </div>
      {expanded && (
        <div id={boxId} className="row-box" role="region" aria-labelledby={headId} onFocus={onFocus}>
          <Slot
            name="panel"
            keyedBy={item.kind}
            props={item.kind === "chat" ? { store, thread: item.thread, autoFocus: false } : { id: item.id, folder: item.folder, autoFocus: false }}
            fallback={item.kind === "terminal" ? TerminalOff : undefined}
          />
        </div>
      )}
    </section>
  );
}

// The row's words when no package says more: the folder's name, as a tab shows it.
function TerminalFolderName({ name }: { name: string }) {
  return <>{`>_ ${name}`}</>;
}

function TerminalOff() {
  return <p className="empty">The terminal is off.</p>;
}
