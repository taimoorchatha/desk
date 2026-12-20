// One terminal's screen: xterm.js, its socket and the wiring between them,
// kept apart from the React view that shows it, so a view can hand it on.
// A terminal tab dragged to another pane is drawn by a new view, because React
// mounts the panel afresh under its new pane. Were the screen closed with the
// old view, the new one would open another socket and replay the ring, which
// flashes the screen, asks answered clipboard questions again and can leave a
// full-screen program blank or draw Ink's last frame twice (docs/spec/terminal.md, risk 3).
import type { Dispatch, SetStateAction } from "react";
import { wireTerminalKeys, type KeyBar } from "./keys.tsx";
import { attachTerminal, type Attached, type Notice, type TerminalStatus } from "./socket.ts";
import { cleanTitle, outputOptions, setMarks, watchOutput, webLinksArgs, type OutputHooks } from "./osc.ts";
import { followTheme, terminalOptions } from "./theme.ts";

// xterm.js is loaded when the first terminal is shown, not with the page.
export type Xterm = {
  Terminal: typeof import("@xterm/xterm").Terminal;
  FitAddon: typeof import("@xterm/addon-fit").FitAddon;
  Unicode11Addon: typeof import("@xterm/addon-unicode11").Unicode11Addon;
  WebLinksAddon: typeof import("@xterm/addon-web-links").WebLinksAddon;
};
let loading: Promise<Xterm> | null = null;

export function loadXterm(): Promise<Xterm> {
  const modules = [import("@xterm/xterm"), import("@xterm/addon-fit"), import("@xterm/addon-unicode11"), import("@xterm/addon-web-links")] as const;
  loading ??= Promise.all(modules).then(([core, fit, unicode, links]) => ({
    Terminal: core.Terminal,
    FitAddon: fit.FitAddon,
    Unicode11Addon: unicode.Unicode11Addon,
    WebLinksAddon: links.WebLinksAddon,
  }));
  return loading;
}

// A resize is applied once the box has held still this long, as xterm.js advises.
const RESIZE_DEBOUNCE_MS = 50;

// Where a view wants the screen drawn, and what it shows of the screen's state.
// typed: sticky Ctrl from the touch row, applied to what the owner types.
export type ScreenView = {
  box: HTMLElement;
  autoFocus?: boolean;
  grid: { current: { cols: number; rows: number } };
  status(status: TerminalStatus): void;
  notice(notice: Notice | null): void;
  keyBar: Dispatch<SetStateAction<KeyBar | null>>;
  bell(): void;
  copyRequest(text: string): void;
  linkHover(address: string | null): void;
  typed(data: string): string;
};

// copyAnswered: the owner chose Copy or Ignore, so a later view doesn't ask again.
export type Screen = { id: string; term: InstanceType<Xterm["Terminal"]>; show(view: ScreenView): void; copyAnswered(): void; close(): void };

export function openScreen(xterm: Xterm, tab: string, id: string, first: ScreenView): Screen {
  let view = first;
  let attached: Attached | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Told again to the next view, which starts out "connecting" with no notice or question.
  let status: TerminalStatus = { kind: "connecting" };
  let notice: Notice | null = null;
  let copyAsk: string | null = null;
  const handlers = {
    status: (next: TerminalStatus) => {
      status = next;
      view.status(next);
    },
    notice: (next: Notice | null) => {
      notice = next;
      view.notice(next);
    },
    title: (text: string) => setMarks(tab, { title: cleanTitle(text) }),
  };
  // A replay writes the ring's old bytes again, so its bells and clipboard
  // questions are skipped: ones already answered must not act a second time.
  // One asked while the tab was hidden is lost too; the program can ask again.
  const output: OutputHooks = {
    title: (title) => setMarks(tab, { title }),
    cwd: (cwd) => setMarks(tab, { cwd }),
    bell: () => {
      if (!attached?.isReplaying()) view.bell();
    },
    copyRequest: (text) => {
      if (attached?.isReplaying()) return;
      copyAsk = text;
      view.copyRequest(text);
    },
    linkHover: (address) => view.linkHover(address),
  };

  // Hidden (a minimized pane, a narrow screen's other panes): detach. Shown:
  // fit the grid to the box, then attach. A box too small for a grid
  // (mid-drag) keeps the last one.
  function follow(): void {
    const isHidden = view.box.clientWidth === 0 || view.box.clientHeight === 0;
    if (isHidden) {
      attached?.detach();
      attached = null;
      return;
    }
    const size = fit.proposeDimensions();
    // The fit addon clamps a tiny box to 2 columns and 1 row, so those mean "too small".
    const fits = size !== undefined && size.cols > 2 && size.rows > 1;
    const isNewGrid = fits && (size.cols !== term.cols || size.rows !== term.rows);
    if (isNewGrid) {
      term.resize(size.cols, size.rows);
      attached?.resize(size.cols, size.rows);
    }
    view.grid.current = { cols: term.cols, rows: term.rows };
    attached ??= attachTerminal(id, term, handlers);
  }

  const observer = new ResizeObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(follow, RESIZE_DEBOUNCE_MS);
  });

  const term = new xterm.Terminal({ allowProposedApi: true, ...terminalOptions(), ...outputOptions(output) });
  const fit = new xterm.FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new xterm.WebLinksAddon(...webLinksArgs(output)));
  const stopWatching = [watchOutput(term, output), followTheme(term)];
  // Unicode 11 widths, so a wide emoji takes the cells a TUI expects.
  term.loadAddon(new xterm.Unicode11Addon());
  term.unicode.activeVersion = "11";
  term.open(view.box);
  let unwireKeys = wireTerminalKeys(term, view.box, view.keyBar);
  term.onData((data) => {
    handlers.notice(null);
    attached?.input(view.typed(data));
  });
  // Mouse reports that aren't UTF-8 come as one character per byte.
  term.onBinary((data) => attached?.input(Uint8Array.from(data, (char) => char.charCodeAt(0) & 0xff)));
  if (view.autoFocus) term.focus();
  observer.observe(view.box);
  follow();

  // xterm.js's open() never moves a terminal it has opened, so its element is moved by hand.
  function show(next: ScreenView): void {
    unwireKeys();
    view = next;
    next.box.appendChild(term.element!);
    unwireKeys = wireTerminalKeys(term, next.box, next.keyBar);
    observer.disconnect();
    observer.observe(next.box);
    next.status(status);
    next.notice(notice);
    if (copyAsk !== null) next.copyRequest(copyAsk);
    if (next.autoFocus) term.focus();
    follow();
  }

  function close(): void {
    clearTimeout(timer);
    observer.disconnect();
    attached?.detach();
    unwireKeys();
    stopWatching.forEach((stop) => stop());
    term.dispose();
  }

  function copyAnswered(): void {
    copyAsk = null;
  }

  return { id, term, show, copyAnswered, close };
}

// A view going away parks its screen under its tab. React runs every effect
// cleanup of a commit before the new effects, so the moved tab's new view
// takes the screen in the same commit; one nobody takes closes right after.
// A view that parks and takes back its own screen is starting a new one
// (Restart, Take it back), so its parked one closes at once.
const parked = new Map<string, { screen: Screen; owner: object }>();

export function parkScreen(tab: string, owner: object, screen: Screen): void {
  parked.set(tab, { screen, owner });
  queueMicrotask(() => {
    if (parked.get(tab)?.screen !== screen) return;
    parked.delete(tab);
    screen.close();
  });
}

export function takeParkedScreen(tab: string, id: string, owner: object): Screen | null {
  const entry = parked.get(tab);
  if (!entry) return null;
  parked.delete(tab);
  const isMoved = entry.owner !== owner && entry.screen.id === id;
  if (isMoved) return entry.screen;
  entry.screen.close();
  return null;
}
