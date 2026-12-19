// What a program's output may make the page do (docs/spec/terminal.md,
// decision 8). xterm.js draws text into cells and nothing here turns output
// into markup; this file decides the rest, sequence by sequence: titles and
// the working directory become plain text, links open only http(s) on the
// owner's click, and a clipboard write waits for the owner's click. Window
// reports, notifications, clipboard reads and images are never answered.
import type { Terminal } from "@xterm/xterm";
import { useSyncExternalStore } from "react";
import { INVISIBLE } from "../../hidden.tsx";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const TITLE_CHARS = 100;
const CWD_CHARS = 1000;
// A request to copy more than this is dropped, not asked about.
const COPY_MAX_BYTES = 1 << 20;

export type OutputHooks = {
  title(text: string): void;
  cwd(path: string): void;
  bell(): void;
  // The program asked to put this text on the clipboard; nothing is copied until the owner agrees.
  copyRequest(text: string): void;
  // The real address under the pointer, or null once it leaves.
  linkHover(address: string | null): void;
};

// Plain text safe to show: cut first, so an escape such as [U+202E] is never
// cut in half, then every control, bidi and zero-width character is made visible.
export function cleanText(raw: string, maxChars: number): string {
  const cut = Array.from(raw).slice(0, maxChars).join("");
  return cut.replace(/[\n\t]/g, " ").replace(INVISIBLE, (char) => `[U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`);
}

export function cleanTitle(raw: string): string {
  return cleanText(raw, TITLE_CHARS);
}

function parseUrl(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

function httpUrl(uri: string): URL | null {
  const url = parseUrl(uri);
  const isHttp = url?.protocol === "http:" || url?.protocol === "https:";
  return isHttp ? url : null;
}

// A plain click belongs to the program (mouse reporting), so a link opens on Cmd+click, Ctrl+click elsewhere.
export function openLink(event: Pick<MouseEvent, "metaKey" | "ctrlKey">, uri: string, isMac = IS_MAC): void {
  const isOpenClick = isMac ? event.metaKey : event.ctrlKey;
  const url = httpUrl(uri);
  if (!isOpenClick || !url) return;
  window.open(url.href, "_blank", "noopener,noreferrer");
}

function linkRules(hooks: OutputHooks) {
  return {
    open: (event: MouseEvent, uri: string) => openLink(event, uri),
    hover: (_event: MouseEvent, uri: string) => hooks.linkHover(httpUrl(uri)?.href ?? null),
    leave: () => hooks.linkHover(null),
  };
}

// Terminal options that decide what output may do, for the Terminal constructor.
export function outputOptions(hooks: OutputHooks) {
  const link = linkRules(hooks);
  return {
    linkHandler: { activate: link.open, hover: link.hover, leave: link.leave, allowNonHttpProtocols: false },
    // Every window report and move stays off: a title report would type
    // program-chosen text into the shell. Said here so no one turns one on.
    windowOptions: {},
  };
}

// The arguments of `new WebLinksAddon(...)`: plain https:// text opens through the same rules.
export function webLinksArgs(hooks: OutputHooks) {
  const link = linkRules(hooks);
  return [link.open, { hover: link.hover, leave: link.leave }] as const;
}

// OSC 7 carries the shell's directory as file://host/path.
export function parseCwd(data: string): string | null {
  const url = parseUrl(data);
  if (url?.protocol !== "file:") return null;
  try {
    return cleanText(decodeURIComponent(url.pathname), CWD_CHARS);
  } catch {
    return null;
  }
}

// OSC 52 is "<where>;<base64>". A read ("?"), a clear (empty), bad base64 and
// anything over 1 MB come back null: never answered, never asked about.
export function parseCopyRequest(data: string): string | null {
  const split = data.indexOf(";");
  if (split === -1) return null;
  const payload = data.slice(split + 1);
  const isReadOrClear = payload === "?" || payload === "";
  const isTooLong = payload.length > Math.ceil((COPY_MAX_BYTES * 4) / 3) + 4;
  if (isReadOrClear || isTooLong) return null;
  try {
    const bytes = Uint8Array.from(atob(payload), (char) => char.charCodeAt(0));
    if (bytes.length > COPY_MAX_BYTES) return null;
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

type Output = Pick<Terminal, "onTitleChange" | "onBell" | "parser">;

// Subscribes to a terminal's titles, bell, OSC 7 and OSC 52; returns what
// stops it. Every other sequence is left to xterm.js, which ignores the ones it doesn't know.
export function watchOutput(term: Output, hooks: OutputHooks): () => void {
  const title = term.onTitleChange((text) => hooks.title(cleanTitle(text)));
  const bell = term.onBell(() => hooks.bell());
  const cwd = term.parser.registerOscHandler(7, (data) => {
    const path = parseCwd(data);
    if (path !== null) hooks.cwd(path);
    return true;
  });
  const copy = term.parser.registerOscHandler(52, (data) => {
    const text = parseCopyRequest(data);
    if (text !== null) hooks.copyRequest(text);
    return true;
  });
  return () => [title, bell, cwd, copy].forEach((subscription) => subscription.dispose());
}

// What the program has said about a terminal, for its tab and the status list.
// Kept by the tab's id, so it outlasts the view that heard it.
export type TerminalMarks = { title: string; cwd: string };
const NO_MARKS: TerminalMarks = { title: "", cwd: "" };
const marks = new Map<string, TerminalMarks>();
const listeners = new Set<() => void>();

export function setMarks(tab: string, patch: Partial<TerminalMarks>): void {
  marks.set(tab, { ...(marks.get(tab) ?? NO_MARKS), ...patch });
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTerminalMarks(tab: string): TerminalMarks {
  return useSyncExternalStore(subscribe, () => marks.get(tab) ?? NO_MARKS, () => NO_MARKS);
}
