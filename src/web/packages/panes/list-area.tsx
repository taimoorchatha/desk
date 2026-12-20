// The list layout: every open chat and terminal as a row in one scrolling
// list (docs/spec/mobile.md). It reads the pane layout and changes it only as
// a tab does, by selecting or closing; expanding and folding are the list's
// own state. So widening the window brings back the same panes and splits.
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { Store } from "../../store.ts";
import { activeKey, selectThread, type Layout } from "./layout.ts";
import { dropGone, expand, fold, loadList, rows, saveList, type ListState } from "./list.ts";
import { ListRow } from "./row.tsx";
import "./list.css";

type Props = { store: Store; layout: Layout; setLayout: Dispatch<SetStateAction<Layout>> };

// The focused tab shows expanded when the list first opens, unless the saved list already expands some.
function initialList(layout: Layout): ListState {
  const saved = dropGone(loadList(), layout);
  const active = activeKey(layout);
  if (saved.expanded.length > 0 || !active) return saved;
  return expand(saved, active);
}

export function ListArea({ store, layout, setLayout }: Props) {
  const [list, setList] = useState(() => initialList(layout));
  const nodes = useRef(new Map<string, HTMLElement>());
  const active = activeKey(layout);
  const shownActive = useRef(active);

  useEffect(() => {
    saveList(list);
  }, [list]);
  useEffect(() => {
    setList((now) => dropGone(now, layout));
  }, [layout]);

  // A tab that becomes the focused one, picked in the sidebar or newly
  // opened, shows expanded and in view, as it would in a pane.
  useEffect(() => {
    if (shownActive.current === active || !active) return;
    shownActive.current = active;
    setList((now) => expand(now, active));
    nodes.current.get(active)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  // Tapping a folded row does what tapping its tab does, then expands it.
  function toggle(key: string) {
    if (list.expanded.includes(key)) return setList((now) => fold(now, key));
    setLayout((now) => selectThread(now, key));
    setList((now) => expand(now, key));
  }
  // Typing in a row makes its tab the focused one, so the pane keys act on it.
  function focusRow(key: string) {
    setLayout((now) => (activeKey(now) === key ? now : selectThread(now, key)));
  }
  function keep(key: string, node: HTMLElement | null) {
    if (node) nodes.current.set(key, node);
    else nodes.current.delete(key);
  }

  return (
    <div className="list-area">
      <div className="list">
        {rows(layout).map((row) => (
          <ListRow
            key={row.key}
            store={store}
            row={row}
            expanded={list.expanded.includes(row.key)}
            onToggle={() => toggle(row.key)}
            onFocus={() => focusRow(row.key)}
            nodeRef={(node) => keep(row.key, node)}
          />
        ))}
      </div>
    </div>
  );
}
