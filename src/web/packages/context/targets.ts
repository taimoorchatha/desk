// What a right-click was on. Packages mark what they draw with data-menu and
// id attributes; this reads only those, never class names, and answers null
// wherever the browser's own menu should stay (decision 3 of the spec).
import { isInTerminal, isTextField } from "../../keys.ts";
import type { MenuTarget, Picked } from "./item.ts";

export type Click = { shiftKey: boolean; isTrusted: boolean; target: EventTarget | null };

type SelectionLike = { toString(): string; containsNode(node: Node, partly: boolean): boolean };

// The words selected under the pointer, or "". A Mac browser selects the word
// under a right-click before the menu opens, so only words that were already
// selected when the button went down count; `before` is what was selected then.
export function selectedUnder(selection: SelectionLike | null, before: string, target: EventTarget | null): string {
  if (!selection) return "";
  const text = selection.toString();
  const isOldSelection = text.trim() !== "" && text === before;
  if (!isOldSelection) return "";
  return selection.containsNode(target as Node, true) ? text : "";
}

// Shift is the escape hatch, and nothing but the owner's own click opens desk's
// menu. Text fields and terminals keep theirs: spellcheck, paste, the program's.
export function pickTarget(click: Click, selected: string): Picked | null {
  if (click.shiftKey || !click.isTrusted) return null;
  if (isTextField(click.target) || isInTerminal(click.target)) return null;
  const element = click.target as Element | null;
  if (typeof element?.closest !== "function") return null;

  const markedElement = element.closest("[data-menu]");
  if (!markedElement) return null;
  const target = markedTarget(markedElement);
  if (!target) return null;
  const marked: Picked = { target, element: markedElement };

  // The innermost wins: a selection, else a link, else the marked element.
  if (selected) return { target: { kind: "selection", text: selected }, element, within: marked };
  const link = element.closest("a[href]");
  const isLinkInside = link !== null && link.closest("[data-menu]") === markedElement;
  const href = isLinkInside ? webHref(link.getAttribute("href") ?? "") : null;
  if (href) return { target: { kind: "link", href }, element: link!, within: marked };
  return marked;
}

// Attributes hold only ids desk made; a mark missing one is no target at all.
function markedTarget(element: Element): MenuTarget | null {
  const kind = element.getAttribute("data-menu");
  const thread = element.getAttribute("data-thread");
  const event = element.getAttribute("data-event");
  const leaf = element.getAttribute("data-leaf");
  const tab = element.getAttribute("data-tab");
  if (kind === "chat" && thread) return { kind, thread };
  if (kind === "tab" && tab && leaf) return { kind, key: tab, leaf };
  if (kind === "pane" && leaf !== null) return { kind, leaf };
  const isEventMark = kind === "message" || kind === "tool";
  if (isEventMark && thread && event) return { kind, thread, event };
  return null;
}

// Only absolute http and https become a link, checked again here although
// markdown.tsx draws no other kind, so a javascript: or data: href never gets
// link items. Parsed with no base, as markdown.tsx does: a relative or #t-
// href is desk's own navigation, not a web page to open in a new tab.
function webHref(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const isWeb = url.protocol === "http:" || url.protocol === "https:";
  return isWeb ? url.href : null;
}
