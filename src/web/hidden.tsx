// Model-written text on an approval card, with every character that renders
// as nothing or reorders text shown as a visible escape such as [U+202E].
// A direction override or a zero-width space could otherwise make a command
// read differently from what runs. Display only: the ask and the rule it
// makes keep the raw text. Which characters count is in src/hidden-chars.ts.
import type { ReactNode } from "react";
import { escapeOf, hasHidden, INVISIBLE } from "../hidden-chars.ts";
import "./hidden.css";

export { hasHidden, INVISIBLE };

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
