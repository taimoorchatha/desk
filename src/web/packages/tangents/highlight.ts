// While a /btw about part of a message is open, or about to be asked, its
// quoted words are marked in the message. The CSS Custom Highlight API paints
// a range without changing the message's DOM, which React owns, and nothing
// from the quote is ever put in the page.
import { useEffect, type RefObject } from "react";
import type { BtwQuote } from "../../../types.ts";
import { findQuote } from "./quote.ts";
import { textRootOf } from "./selection.ts";

const NAME = "btw-quote";

function textNodesOf(node: Node): Text[] {
  const isText = node.nodeType === 3;
  if (isText) return [node as Text];
  return [...node.childNodes].flatMap(textNodesOf);
}

// The quoted words as a range in the chat's messages under `scope`, or null
// when the message isn't shown or no longer holds them (redacted, say).
export function quoteRange(scope: Element, quote: BtwQuote): Range | null {
  // Compared, not put in a selector: the id is data.
  const marks = [...scope.querySelectorAll<HTMLElement>(".messages [data-btw-event]")];
  const message = marks.find((mark) => mark.dataset.btwEvent === quote.event)?.closest(".with-actions");
  const root = message && textRootOf(message);
  if (!root) return null;
  const nodes = textNodesOf(root);
  const at = findQuote(nodes.map((node) => node.data).join(""), quote.text, quote.offset);
  if (!at) return null;
  const range = document.createRange();
  let passed = 0;
  for (const node of nodes) {
    const end = passed + node.data.length;
    if (at.start >= passed && at.start < end) range.setStart(node, at.start - passed);
    if (at.end > passed && at.end <= end) range.setEnd(node, at.end - passed);
    passed = end;
  }
  return range;
}

// Marks `quote` in the pane that holds `panel`, until it changes or the panel closes.
export function useQuoteHighlight(panel: RefObject<HTMLElement | null>, quote: BtwQuote | undefined): void {
  const { event, text, offset } = quote ?? {};
  useEffect(() => {
    const scope = panel.current?.parentElement;
    const highlights = typeof CSS === "undefined" ? undefined : CSS.highlights;
    if (!event || !text || !scope || !highlights) return;
    const range = quoteRange(scope, { event, text, offset });
    if (!range) return;
    // One highlight for the page, holding each open panel's range.
    const highlight = highlights.get(NAME) ?? new Highlight();
    highlights.set(NAME, highlight);
    highlight.add(range);
    return () => void highlight.delete(range);
  }, [panel, event, text, offset]);
}
