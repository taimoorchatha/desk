// Model-written text on an approval card, with every character that renders
// as nothing or reorders text shown as a visible escape such as [U+202E].
// A direction override or a zero-width space could otherwise make a command
// read differently from what runs. Display only: the ask and the rule it
// makes keep the raw text.
import type { ReactNode } from "react";
import "./hidden.css";

// Every code point that renders as nothing, as a blank, or reorders text:
// controls and format characters (zero-width spaces, bidi overrides, Unicode
// tags), every space and separator but the plain space, the characters Unicode
// says draw nothing by default (variation selectors, Hangul fillers, the
// combining grapheme joiner), and two blank glyphs, Braille blank and the
// musical null notehead. A space other than U+0020 is escaped because it reads
// exactly like one in a folder name. Newline and tab stay.
export const INVISIBLE = /[^\P{C}\n\t]|[^\P{Z} ]|[\p{Default_Ignorable_Code_Point}⠀\u{1D159}]/gu;

export function hasHidden(text: string): boolean {
  return text.search(INVISIBLE) !== -1;
}

function escapeOf(char: string): string {
  const hex = char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
  return `[U+${hex}]`;
}

export function Shown({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INVISIBLE)) {
    parts.push(text.slice(last, match.index));
    parts.push(<mark key={match.index} className="hidden-char">{escapeOf(match[0])}</mark>);
    last = match.index + match[0].length;
  }
  parts.push(text.slice(last));
  return <>{parts}</>;
}

// One line under the card's text when any of it holds hidden characters.
export function HiddenNote({ texts }: { texts: string[] }) {
  if (!texts.some(hasHidden)) return null;
  return <div className="hidden-note">This text holds hidden characters, shown above as [U+…]. What runs includes them.</div>;
}
