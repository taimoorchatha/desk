// Characters that hide or disguise text: shared by the page, which shows each
// one as a visible escape such as [U+202E], and the server, which refuses them
// in memories. Text the owner approves may reach a system prompt, so the owner
// must see every character in it: a direction override or a zero-width space
// could make text read differently from what a model is given.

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

export function escapeOf(char: string): string {
  const hex = char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
  return `[U+${hex}]`;
}

// The text with each hidden character written out as its escape.
export function escapeHidden(text: string): string {
  return text.replace(INVISIBLE, escapeOf);
}
