// A /btw about part of one message: reading its quote back, and finding the
// quoted words in the message as shown. Pure, so it needs no page.
import type { BtwQuote, EventData, StoredEvent } from "../../../types.ts";

// The route's cap on a quote's length.
export const QUOTE_MAX = 2000;

// The quote a side question was asked about, on its first question.
export function quoteOf(own: StoredEvent[]): BtwQuote | undefined {
  const first = own.find((event) => event.type === "msg.user");
  return (first?.data as EventData["msg.user"] | undefined)?.quote;
}

// The route stores a quoted question as "About this part:", the quoted
// lines and a blank line before the question (aboutQuote in
// src/http/branches.ts), so the panel can show the quote apart.
export function questionOf(text: string, quote: BtwQuote): string {
  const quoted = quote.text.split("\n").map((line) => `> ${line}`).join("\n");
  const prefix = `About this part:\n${quoted}\n\n`;
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

// A chip's short form of the quote: its first words, on one line.
export function shortQuote(text: string, max = 40): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  return `${line.slice(0, max - 1).trimEnd()}…`;
}

// Where the quote is in `shown`, the message's text: [start, end), or null
// when it no longer is there (redacted, say). Whitespace doesn't count,
// because a selection's text and the page's text break lines differently.
// Of several matches, the one that starts nearest `near`.
export function findQuote(shown: string, quote: string, near = 0): { start: number; end: number } | null {
  const wanted = quote.replace(/\s+/g, "");
  if (!wanted) return null;
  const kept: number[] = [];
  for (let i = 0; i < shown.length; i++) if (!/\s/.test(shown[i]!)) kept.push(i);
  const squeezed = kept.map((i) => shown[i]).join("");
  let best: { start: number; end: number } | null = null;
  for (let at = squeezed.indexOf(wanted); at !== -1; at = squeezed.indexOf(wanted, at + 1)) {
    const found = { start: kept[at]!, end: kept[at + wanted.length - 1]! + 1 };
    const isNearer = !best || Math.abs(found.start - near) < Math.abs(best.start - near);
    if (isNearer) best = found;
  }
  return best;
}
