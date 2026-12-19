// The small "btw" button by words selected in one of this chat's messages:
// a click asks on the side about them.
import { useRef } from "react";
import { askAbout, usePicked, type Picked } from "./selection.ts";

export const ASK_SELECTION = "Ask on the side about the selection";

// Just above the selection's end, or below it when that is the pane's top.
function placeIn(pane: Element, picked: Picked) {
  const paneBox = pane.getBoundingClientRect();
  const above = picked.box.top - paneBox.top - 28;
  const top = above >= 0 ? above : picked.box.bottom - paneBox.top + 4;
  const left = Math.min(Math.max(0, picked.box.right - paneBox.left - 20), paneBox.width - 48);
  return { top, left };
}

// A hidden mark always stands in the pane, so the button knows its pane
// without adding a control to every chat while nothing is selected.
export function AskSelection({ thread }: { thread: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const picked = usePicked();
  const pane = ref.current?.parentElement;
  const isHere = picked !== null && picked.thread === thread && pane?.contains(picked.message) === true;
  return (
    <>
      <span ref={ref} hidden />
      {isHere && (
        <button
          className="btw-select"
          style={placeIn(pane!, picked)}
          aria-label={ASK_SELECTION}
          title={`${ASK_SELECTION} (Alt+Shift+/)`}
          // Pressing it mustn't clear the selection before the click reads it.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => askAbout(picked)}
        >
          btw
        </button>
      )}
    </>
  );
}
