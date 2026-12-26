// Going to one message in a chat, as a search hit does: whoever asks names the
// message and the words to mark, and the view that shows that chat scrolls
// there. The ask waits here until such a view takes it, so it works the same
// whether the chat is open already or opens because of it. A module, not an
// import of the chat view, so the package that asks needs nothing of the
// package that shows.
import { useSyncExternalStore } from "react";
import "./jump.css";

// `cursor` is the event's place in the log, which a record pages by.
export type Jump = { thread: string; eventId: string; cursor: number; words: string[] };

const waiting = new Map<string, Jump>();
const listeners = new Set<() => void>();
const TEXT_NODE = 3;
const HIGHLIGHT = "search-hit";
// A pasted blob can hold a word a million times. Chrome throws on about 100k
// ranges in one Highlight, and the first screenful is all a reader sees.
const MAX_MARKS = 1000;
let markedRow: Element | null = null;

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function jumpTo(jump: Jump): void {
  waiting.set(jump.thread, jump);
  notify();
}

// The jump waiting for this thread, until a view of it calls jumpDone.
export function useJump(thread: string): Jump | undefined {
  const snapshot = () => waiting.get(thread);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function jumpDone(jump: Jump): void {
  if (waiting.get(jump.thread) !== jump) return;
  waiting.delete(jump.thread);
  notify();
}

// Scrolls `box`, and only it, so the message sits a third of the way down,
// outlines the message for a moment and marks the words in it. Rows carry
// their event in data-event (the chat's and the record's msg-mark). Returns
// false if no row in the box has the message.
export function showJump(box: HTMLElement, jump: Jump): boolean {
  const row = rowOf(box, jump.eventId);
  if (!row) return false;
  // A msg-mark has display: contents, so it has no box of its own to measure.
  const shown = row.firstElementChild ?? row;
  const offset = shown.getBoundingClientRect().top - box.getBoundingClientRect().top;
  box.scrollTop = Math.max(0, box.scrollTop + offset - box.clientHeight / 3);
  markedRow?.removeAttribute("data-search-hit");
  row.setAttribute("data-search-hit", "");
  markedRow = row;
  markWords(row, jump.words);
  return true;
}

// The row in `box` that draws the message, if one is drawn.
export function rowOf(box: Element, eventId: string): Element | undefined {
  return [...box.querySelectorAll("[data-event]")].find((element) => element.getAttribute("data-event") === eventId);
}

// The CSS Custom Highlight API marks text without changing the page, so the
// renderers that drew the message are untouched. A browser without it gets
// the outline alone.
function markWords(row: Element, words: string[]): void {
  const canHighlight = typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
  if (!canHighlight) return;
  const highlight = new Highlight();
  for (const [node, start, end] of wordsIn(row, words)) {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    highlight.add(range);
  }
  CSS.highlights.set(HIGHLIGHT, highlight);
}

// Where each word appears in the text under `root`, any case, the first
// MAX_MARKS of them.
export function wordsIn(root: Node, words: string[]): [Node, number, number][] {
  const lowered = words.map((word) => word.toLowerCase()).filter((word) => word !== "");
  const found: [Node, number, number][] = [];
  const visit = (node: Node) => {
    if (found.length >= MAX_MARKS) return;
    if (node.nodeType !== TEXT_NODE) return node.childNodes.forEach(visit);
    const text = node.textContent ?? "";
    const lower = text.toLowerCase();
    // A few letters change length in lower case, and then the places would be wrong.
    if (lower.length !== text.length) return;
    for (const word of lowered) {
      for (let at = lower.indexOf(word); at !== -1; at = lower.indexOf(word, at + word.length)) {
        if (found.length >= MAX_MARKS) return;
        found.push([node, at, at + word.length]);
      }
    }
  };
  visit(root);
  return found;
}
