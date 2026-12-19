// Words selected in one message of a chat, which a /btw can ask about. One
// listener for the whole page, so a pane that shows no selection pays nothing.
import { useSyncExternalStore } from "react";
import type { BtwQuote } from "../../../types.ts";
import { isTextField } from "../../keys.ts";
import { QUOTE_MAX } from "./quote.ts";
import { showPanel } from "./state.ts";

export type Picked = { thread: string; quote: BtwQuote; message: Element; box: DOMRect };

// The message's words: the owner's text, or a reply's rendered markdown, but
// not its buttons or its thinking.
export function textRootOf(message: Element): Element | null {
  return message.querySelector(":scope > .msg.user, :scope > .msg > .markdown");
}

// Each message a chat draws with actions carries a hidden mark naming its
// event and chat (chip-line.tsx), which is how a selection finds them.
export function pick(selection: Selection | null): Picked | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const start = range.startContainer;
  const isElement = start.nodeType === 1;
  const startElement = isElement ? (start as Element) : start.parentElement;
  const message = startElement?.closest(".messages .with-actions");
  const mark = message?.querySelector<HTMLElement>(":scope > .actions [data-btw-event]");
  const root = message && textRootOf(message);
  if (!message || !mark || !root?.contains(start)) return null;
  // A selection that runs on into the next message quotes only this one's part.
  const part = range.cloneRange();
  const isClipped = !root.contains(range.endContainer);
  if (isClipped) part.setEnd(root, root.childNodes.length);
  // The selection's own text keeps its line breaks, which the model reads better.
  const raw = isClipped ? part.toString() : selection.toString();
  const text = raw.trim().slice(0, QUOTE_MAX);
  if (!text) return null;
  const before = document.createRange();
  before.setStart(root, 0);
  before.setEnd(part.startContainer, part.startOffset);
  const offset = before.toString().length + raw.length - raw.trimStart().length;
  const quote = { event: mark.dataset.btwEvent!, text, offset };
  return { thread: mark.dataset.btwTab!, quote, message, box: part.getBoundingClientRect() };
}

let current: Picked | null = null;
// The last pick, kept while the caret is in a text field, such as the
// palette's: opening the palette mustn't lose what it would ask about.
let remembered: Picked | null = null;
const listeners = new Set<() => void>();

// What the page's selection now picks, with the element that has the caret.
export function noteSelection(selection: Selection | null, active: Element | null): void {
  current = pick(selection);
  if (current) remembered = current;
  else if (!isTextField(active)) remembered = null;
  for (const listener of listeners) listener();
}

const update = () => noteSelection(document.getSelection(), document.activeElement);

function subscribe(listener: () => void) {
  if (listeners.size === 0) {
    document.addEventListener("selectionchange", update);
    // Scrolling moves the selection, and its button with it.
    document.addEventListener("scroll", update, true);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    document.removeEventListener("selectionchange", update);
    document.removeEventListener("scroll", update, true);
  };
}

export function usePicked(): Picked | null {
  return useSyncExternalStore(subscribe, () => current, () => current);
}

export function rememberedPick(): Picked | null {
  return remembered;
}

// Opens the chat's panel with the quote above its input, ready to ask.
export function askAbout(picked: Picked): void {
  showPanel(picked.thread, { quote: picked.quote, focus: true });
}
