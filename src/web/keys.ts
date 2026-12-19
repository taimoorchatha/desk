// The one key listener: a key press runs the command that a keybinding
// contribution names. Packages add both through slots, so no package listens
// for keys of its own and two can't fight over one press.
import { useEffect } from "react";
import { contributionsOf, type Command, type CommandContext, type Keybinding } from "./slots.tsx";
import type { Store } from "./store.ts";

export const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export type Press = Pick<KeyboardEvent, "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

// KeyboardEvent.code names the key, not what it types, so Alt+W on a Mac still
// reads as W rather than the ∑ it types.
const CODES: Record<string, string> = { "[": "BracketLeft", "]": "BracketRight", "\\": "Backslash", "/": "Slash", ",": "Comma", ".": "Period", "`": "Backquote" };

function codeOf(key: string): string {
  if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  return CODES[key] ?? key;
}

// "Mod+Shift+K": the last part is the key and the rest are modifiers, which
// must be exactly the ones held.
export function matchesKeys(keys: string, press: Press, isMac = IS_MAC): boolean {
  const parts = keys.split("+");
  const key = parts.pop()!;
  const wanted = new Set(parts.map((part) => (part === "Mod" ? (isMac ? "Cmd" : "Ctrl") : part)));
  const held = { Cmd: press.metaKey, Ctrl: press.ctrlKey, Alt: press.altKey, Shift: press.shiftKey };
  for (const [name, isDown] of Object.entries(held)) {
    if (isDown !== wanted.has(name)) return false;
  }
  return press.code === codeOf(key);
}

export function isTextField(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  return ["INPUT", "TEXTAREA", "SELECT"].includes(element.nodeName) || element.isContentEditable === true;
}

// A terminal's screen box carries data-desk-terminal; xterm.js types through a
// textarea inside it.
export function isInTerminal(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (typeof element?.closest !== "function") return false;
  return element.closest("[data-desk-terminal]") !== null;
}

export function threadInUrl(): string {
  const match = location.hash.match(/^#t-(.+)$/);
  return match ? match[1]! : "";
}

export function commandById(id: string): Command | undefined {
  return contributionsOf("command").find((each) => each.id === id) as Command | undefined;
}

export function onKeyDown(e: KeyboardEvent, store: Store, isMac = IS_MAC): void {
  // A focused panel that handled the key itself, such as Esc in a rename
  // field, keeps it. A key that picks an IME candidate is the IME's.
  if (e.defaultPrevented || e.isComposing) return;
  const ctx: CommandContext = { store, thread: threadInUrl() };
  const typing = isTextField(e.target);
  // On a Mac, Option without Cmd or Ctrl types a character (£, “, and [ on a
  // German Mac), so in a text field it is text unless the binding says it wins.
  const typesCharacter = isMac && e.altKey && !e.metaKey && !e.ctrlKey;
  // Inside a terminal, Ctrl, Alt and Option keys are the program's (Ctrl+\ is
  // SIGQUIT, Alt+[ starts an escape sequence). Cmd on a Mac stays desk's:
  // terminals never send Cmd to a program.
  const isProgramsKey = isInTerminal(e.target) && !(isMac && e.metaKey);
  for (const binding of contributionsOf("keybinding") as Keybinding[]) {
    if (!matchesKeys(binding.keys, e, isMac)) continue;
    if (isProgramsKey && !binding.inTerminals) continue;
    const isTypedText = typing && (!binding.inInputs || (typesCharacter && !binding.winsOnMac));
    if (isTypedText) continue;
    if (binding.when && !binding.when(ctx, e.target)) continue;
    const command = commandById(binding.command);
    if (!command) continue;
    e.preventDefault();
    // A key has nowhere to show a failure, so it goes to the console, not nowhere.
    void command.run(ctx, "").catch((error) => console.error(`${command.id} failed:`, error));
    return;
  }
}

export function useKeys(store: Store): void {
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKeyDown(e, store);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [store]);
}
