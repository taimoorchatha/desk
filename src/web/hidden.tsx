// Model-written or untrusted text the owner reviews (approval cards, the tool
// timeline, memories, project instructions), with every character that renders
// as nothing or reorders text shown as a visible escape such as [U+202E]. A
// direction override or a zero-width space could otherwise make a command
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

// A text file as an editor shows it. Its CRLF line ends and a byte-order mark
// before the first character hide nothing: the page draws a line break, the
// model reads one, and the BOM is only the file's encoding. Marking them would
// flag every file saved on Windows and teach the owner to skip the note. A CR
// inside a line, or a BOM past the start, still shows.
export function asFile(text: string): string {
  return text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
}

// One line under the text when any of it holds hidden characters. `uses` says
// what takes the text as it really is; by default, a command that runs.
export function HiddenNote({ texts, uses = "What runs includes them." }: { texts: string[]; uses?: string }) {
  if (!texts.some(hasHidden)) return null;
  return <div className="hidden-note">This text holds hidden characters, shown above as [U+…]. {uses}</div>;
}
