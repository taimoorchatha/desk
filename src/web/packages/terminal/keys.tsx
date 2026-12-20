// A terminal's keys, copy and paste (docs/spec/terminal.md, decision 7): the
// escape key and its first-time hint, Ctrl+Shift+C off a Mac, the paste
// checks, Option as Meta, and the browser's question before it closes a page
// with a shell running. view.tsx wires each terminal through here.
import { type Dispatch, type SetStateAction, useEffect } from "react";
import type { Terminal } from "@xterm/xterm";
import { deskFetch } from "../../api.ts";
import { IS_MAC, isInTerminal, matchesKeys } from "../../keys.ts";
import { contributionsOf, type Command, type Keybinding } from "../../slots.tsx";
import "./keys.css";

// One line over the screen: the hint, a refused paste, or the paste question.
export type KeyBar = { kind: "hint" | "refused"; text: string } | { kind: "ask"; text: string; answer: (paste: boolean) => void };
type ShowBar = Dispatch<SetStateAction<KeyBar | null>>;
type Term = Pick<Terminal, "options" | "hasSelection" | "getSelection" | "paste" | "focus" | "attachCustomKeyEventHandler">;

const LEAVE = "terminal.leave";
// Claude Code's docs give the same advice for large pastes.
export const MAX_PASTE_BYTES = 4 << 20;
const HINT_MS = 3000;
const HINTED = "desk.terminal.hinted";

// To the terminal pane's selected tab, else the sidebar. Plain Esc stays the
// program's, since it interrupts Claude Code.
export async function leave(): Promise<void> {
  const focused = document.activeElement as HTMLElement | null;
  const tab = focused?.closest("[data-pane]")?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
  const next = tab ?? document.querySelector<HTMLElement>("nav a, nav button");
  if (next) next.focus();
  else focused?.blur();
}

export const terminalCommands: Command[] = [{ id: LEAVE, title: "Leave the terminal", run: leave }];
export const terminalKeys: Keybinding[] = [{ keys: "Mod+Escape", command: LEAVE, inInputs: true, inTerminals: true, when: (_ctx, target) => isInTerminal(target) }];

// "Mod+Escape" as the keyboard names it: "Cmd+Esc" on a Mac, "Ctrl+Esc" elsewhere.
export function keyLabel(keys: string, isMac = IS_MAC): string {
  const names: Record<string, string> = { Mod: isMac ? "Cmd" : "Ctrl", Escape: "Esc" };
  return keys
    .split("+")
    .map((part) => names[part] ?? part)
    .join("+");
}

export type PasteCheck = { kind: "ok" } | { kind: "refused" | "ask"; text: string };

// A shell at its prompt runs each pasted line as it arrives, so a copied web
// snippet with a hidden line would run unseen. Bracketed paste doesn't make a
// paste safe: any output can turn the mode on (ESC[?2004h, from `cat` of a
// file), and then a program that doesn't read the markers, such as sh or
// `read`, still runs each line (audit 2, UI-2). So a line break asks whatever
// the mode. xterm.js passes the text through untouched, so a control key such
// as Ctrl+O (zsh's accept-line) runs a line without a break: any control
// character but tab, CR and LF asks too.
export function checkPaste(text: string): PasteCheck {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_PASTE_BYTES) return { kind: "refused", text: `That's ${(bytes / (1 << 20)).toFixed(1)} MB; paste it into a file instead.` };
  const hasControlKey = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text);
  if (hasControlKey) return { kind: "ask", text: "This paste has control characters, such as Esc, that a program can act on as keys. Paste it?" };
  const hasLineBreak = /[\r\n]/.test(text);
  if (!hasLineBreak) return { kind: "ok" };
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 1) return { kind: "ask", text: "Paste 1 line? It runs as it arrives." };
  return { kind: "ask", text: `Paste ${lines.length} lines? Each runs as it arrives.` };
}

// A key desk keeps inside a terminal: one bound with inTerminals, or one with
// Cmd on a Mac. xterm.js then leaves it alone and desk's key listener runs it;
// otherwise xterm.js would send Cmd+Esc to the program as a plain Esc.
function isDesksKey(event: KeyboardEvent, isMac: boolean): boolean {
  const bindings = contributionsOf("keybinding") as Keybinding[];
  const isKept = (binding: Keybinding) => binding.inTerminals === true || (isMac && event.metaKey);
  return bindings.some((binding) => matchesKeys(binding.keys, event, isMac) && isKept(binding));
}

// On unless the owner turned it off in Settings, Terminal, to type accented characters.
async function readOptionIsMeta(): Promise<boolean> {
  const res = await deskFetch("/api/settings").catch(() => null);
  if (!res?.ok) return true;
  const body = await res.json().catch(() => null);
  return body?.file?.terminal?.macOptionIsMeta !== false;
}

// Wires one terminal's keys and paste; returns what undoes it.
export function wireTerminalKeys(term: Term, box: HTMLElement, show: ShowBar, isMac = IS_MAC): () => void {
  let isGone = false;
  let isRefusalShown = false;
  let hintTimer: ReturnType<typeof setTimeout> | undefined;

  // Option as Meta, so Claude Code's Option+Enter and Option+P reach it.
  term.options.macOptionIsMeta = true;
  void readOptionIsMeta().then((isOn) => {
    if (!isGone) term.options.macOptionIsMeta = isOn;
  });

  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    if (isRefusalShown) {
      isRefusalShown = false;
      show((now) => (now?.kind === "refused" ? null : now));
    }
    if (isDesksKey(event, isMac)) return false;
    // On a Mac, Cmd+C is the browser's copy, which xterm.js answers with the selection.
    const isCopy = !isMac && matchesKeys("Ctrl+Shift+C", event, false);
    if (!isCopy) return true;
    event.preventDefault();
    if (term.hasSelection()) void navigator.clipboard.writeText(term.getSelection()).catch(() => {});
    return false;
  });

  // Caught on its way down to xterm.js's textarea, before xterm.js sends it.
  function onPaste(event: ClipboardEvent): void {
    const text = event.clipboardData?.getData("text/plain") ?? "";
    const check = checkPaste(text);
    if (check.kind === "ok") return;
    event.preventDefault();
    event.stopPropagation();
    if (check.kind === "refused") {
      isRefusalShown = true;
      return show({ kind: "refused", text: check.text });
    }
    const answer = (paste: boolean) => {
      show(null);
      if (paste) term.paste(text);
      term.focus();
    };
    show({ kind: "ask", text: check.text, answer });
  }

  // Once per browser, the first time any terminal takes focus.
  function onFocus(): void {
    if (localStorage.getItem(HINTED) !== null) return;
    localStorage.setItem(HINTED, "1");
    const binding = (contributionsOf("keybinding") as Keybinding[]).find((each) => each.command === LEAVE);
    if (!binding) return;
    show({ kind: "hint", text: `${keyLabel(binding.keys, isMac)} to leave the terminal` });
    hintTimer = setTimeout(() => show((now) => (now?.kind === "hint" ? null : now)), HINT_MS);
  }

  box.addEventListener("paste", onPaste, true);
  box.addEventListener("focusin", onFocus);
  return () => {
    isGone = true;
    clearTimeout(hintTimer);
    box.removeEventListener("paste", onPaste, true);
    box.removeEventListener("focusin", onFocus);
    show(null);
  };
}

// Off a Mac the browser keeps Ctrl+W whatever a page does, and Ctrl+W is a
// shell's delete-word: while a terminal runs, the browser asks before closing.
export function useLeaveGuard(isRunning: boolean, isMac = IS_MAC): void {
  useEffect(() => {
    if (!isRunning || isMac) return;
    const ask = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Browsers from before preventDefault was enough ask only for this.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [isRunning, isMac]);
}

// Over the top of the screen, so showing it never changes the grid's size,
// which would make a full-screen program redraw.
export function TerminalKeyBar({ bar }: { bar: KeyBar | null }) {
  if (!bar) return null;
  const answers = bar.kind === "ask" && (
    <>
      {" "}
      <button className="terminal-action" onClick={() => bar.answer(true)}>
        Paste
      </button>{" "}
      ·{" "}
      <button className="terminal-action" onClick={() => bar.answer(false)}>
        Cancel
      </button>
    </>
  );
  return (
    <div className="terminal-keybar-anchor">
      <p className="terminal-keybar" role="status">
        {bar.text}
        {answers}
      </p>
    </div>
  );
}
