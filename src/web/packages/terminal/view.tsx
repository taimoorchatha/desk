// One terminal, drawn in its tab by xterm.js (docs/spec/terminal.md, decisions
// 4, 6 and 9). The terminal runs on desk; this view attaches while it is shown
// and detaches when its pane is minimized or its box has no size, so a terminal
// nobody looks at costs the page nothing.
import { useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";
import { leave, TerminalKeyBar, useLeaveGuard, wireTerminalKeys, type KeyBar } from "./keys.tsx";
import { attachTerminal, endTerminal, rememberRestart, restartedAs, startTerminal, type Attached, type Notice, type TerminalStatus } from "./socket.ts";
import { cleanTitle, outputOptions, setMarks, watchOutput, webLinksArgs, type OutputHooks } from "./osc.ts";
import { followTheme, terminalOptions } from "./theme.ts";
import { keyBytes, TouchKeys, useStickyCtrl, useTouchScreen, type TouchKey } from "./touch-keys.tsx";
import "./view.css";
import "./terminal.css";

type TerminalPanelProps = { id: string; folder: string; autoFocus?: boolean };

// xterm.js is loaded when the first terminal is shown, not with the page.
type Xterm = {
  Terminal: typeof import("@xterm/xterm").Terminal;
  FitAddon: typeof import("@xterm/addon-fit").FitAddon;
  Unicode11Addon: typeof import("@xterm/addon-unicode11").Unicode11Addon;
  WebLinksAddon: typeof import("@xterm/addon-web-links").WebLinksAddon;
};
let loading: Promise<Xterm> | null = null;

function loadXterm(): Promise<Xterm> {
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
const BELL_FLASH_MS = 250;

export function TerminalView({ id: tab, folder, autoFocus }: TerminalPanelProps) {
  const [id, setId] = useState(() => restartedAs(tab));
  const [status, setStatus] = useState<TerminalStatus>({ kind: "connecting" });
  const [notice, setNotice] = useState<Notice | null>(null);
  const [keyBar, setKeyBar] = useState<KeyBar | null>(null);
  // Bumped by "Take it back", to attach again.
  const [attempt, setAttempt] = useState(0);
  // A second click while desk starts the first shell would start a shell no tab shows.
  const [restarting, setRestarting] = useState(false);
  const isRestarting = useRef(false);
  // What the program's output is waiting on: a clipboard write the owner hasn't answered, the link under the pointer, the bell.
  const [copyAsk, setCopyAsk] = useState<string | null>(null);
  const [linkAddress, setLinkAddress] = useState<string | null>(null);
  const [isBelling, setBelling] = useState(false);
  const bellTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const box = useRef<HTMLDivElement>(null);
  const grid = useRef({ cols: 80, rows: 24 });
  const termRef = useRef<InstanceType<Xterm["Terminal"]>>(undefined);
  const isTouchScreen = useTouchScreen();
  const ctrl = useStickyCtrl();
  useLeaveGuard(status.kind === "running");

  useEffect(() => {
    let isGone = false;
    let attached: Attached | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let term: InstanceType<Xterm["Terminal"]> | undefined;
    let fit: InstanceType<Xterm["FitAddon"]> | undefined;
    let unwireKeys: (() => void) | undefined;
    const handlers = { status: setStatus, notice: setNotice, title: (text: string) => setMarks(tab, { title: cleanTitle(text) }) };
    // A replay writes the ring's old bytes again, so its bells and clipboard
    // questions are skipped: ones already answered must not act a second time.
    // One asked while the tab was hidden is lost too; the program can ask again.
    const output: OutputHooks = {
      title: (title) => setMarks(tab, { title }),
      cwd: (cwd) => setMarks(tab, { cwd }),
      bell: () => {
        if (attached?.isReplaying()) return;
        setBelling(true);
        clearTimeout(bellTimer.current);
        bellTimer.current = setTimeout(() => setBelling(false), BELL_FLASH_MS);
      },
      copyRequest: (text) => {
        if (attached?.isReplaying()) return;
        setCopyAsk(text);
      },
      linkHover: setLinkAddress,
    };
    let stopWatching: (() => void)[] = [];

    // Hidden (a minimized pane, a narrow screen's other panes): detach. Shown:
    // fit the grid to the box, then attach. A box too small for a grid
    // (mid-drag) keeps the last one.
    function follow(): void {
      if (!term || !fit || !box.current) return;
      const isHidden = box.current.clientWidth === 0 || box.current.clientHeight === 0;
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
      grid.current = { cols: term.cols, rows: term.rows };
      attached ??= attachTerminal(id, term, handlers);
    }

    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(follow, RESIZE_DEBOUNCE_MS);
    });

    loadXterm().then(
      (xterm) => {
        if (isGone || !box.current) return;
        term = new xterm.Terminal({ allowProposedApi: true, ...terminalOptions(), ...outputOptions(output) });
        fit = new xterm.FitAddon();
        term.loadAddon(fit);
        term.loadAddon(new xterm.WebLinksAddon(...webLinksArgs(output)));
        stopWatching = [watchOutput(term, output), followTheme(term)];
        // Unicode 11 widths, so a wide emoji takes the cells a TUI expects.
        term.loadAddon(new xterm.Unicode11Addon());
        term.unicode.activeVersion = "11";
        term.open(box.current);
        termRef.current = term;
        unwireKeys = wireTerminalKeys(term, box.current, setKeyBar);
        term.onData((data) => {
          setNotice(null);
          attached?.input(ctrl.apply(data));
        });
        // Mouse reports that aren't UTF-8 come as one character per byte.
        term.onBinary((data) => attached?.input(Uint8Array.from(data, (char) => char.charCodeAt(0) & 0xff)));
        if (autoFocus) term.focus();
        observer.observe(box.current);
        follow();
      },
      (err: unknown) => setStatus({ kind: "unloaded", text: `The terminal couldn't load: ${String(err)}` }),
    );

    return () => {
      isGone = true;
      clearTimeout(timer);
      observer.disconnect();
      attached?.detach();
      unwireKeys?.();
      stopWatching.forEach((stop) => stop());
      // A new shell (Restart) or a new attach must not inherit the old program's question or flash.
      clearTimeout(bellTimer.current);
      setBelling(false);
      setCopyAsk(null);
      setLinkAddress(null);
      termRef.current = undefined;
      term?.dispose();
    };
  }, [id, attempt]);

  // A new shell in the same folder, in this tab. An exited one is ended on
  // desk first, so its ring of output doesn't stay behind.
  async function restart(): Promise<void> {
    if (isRestarting.current) return;
    isRestarting.current = true;
    setRestarting(true);
    const old = id;
    try {
      const created = await startTerminal(folder, grid.current.cols, grid.current.rows);
      if (status.kind === "exited") void endTerminal(old);
      rememberRestart(tab, created.id);
      setStatus({ kind: "connecting" });
      setId(created.id);
    } catch (err) {
      setStatus({ kind: "refused", text: String(err) });
    } finally {
      isRestarting.current = false;
      setRestarting(false);
    }
  }

  // Through the terminal's own input, so Ctrl armed on the row applies to these too.
  function pressTouchKey(key: TouchKey): void {
    const term = termRef.current;
    if (term) term.input(keyBytes(key, term.modes.applicationCursorKeysMode));
  }

  const isDimmed = status.kind !== "running" && status.kind !== "connecting";
  const className = ["terminal", isDimmed && "dimmed", isBelling && "belling"].filter(Boolean).join(" ");
  return (
    <div className={className}>
      <TerminalBar status={status} notice={notice} restarting={restarting} onRestart={() => void restart()} onTakeBack={() => setAttempt((n) => n + 1)} />
      {copyAsk !== null && <CopyBar text={copyAsk} onDone={() => setCopyAsk(null)} />}
      <TerminalKeyBar bar={keyBar} />
      <div ref={box} className="terminal-screen" data-desk-terminal="" />
      {isTouchScreen && <TouchKeys isCtrlArmed={ctrl.isArmed} onCtrl={ctrl.toggle} onKey={pressTouchKey} onDone={() => void leave()} />}
      {linkAddress !== null && <p className="terminal-link">{linkAddress}</p>}
    </div>
  );
}

// A program asked to write the clipboard. Only the length is said: nothing the
// program wrote is shown here, and the click is the gesture the browser needs.
export function CopyBar({ text, onDone }: { text: string; onDone: () => void }) {
  const length = Array.from(text).length;
  const copy = () => {
    void navigator.clipboard.writeText(text).catch(() => null);
    onDone();
  };
  return (
    <p className="terminal-bar terminal-copy">
      The program wants to copy {length} {length === 1 ? "character" : "characters"}.{" "}
      <button className="terminal-action" onClick={copy}>
        Copy
      </button>{" "}
      <button className="terminal-action" onClick={onDone}>
        Ignore
      </button>
    </p>
  );
}

type BarProps = { status: TerminalStatus; notice: Notice | null; restarting?: boolean; onRestart: () => void; onTakeBack: () => void };

// One line, only when there is something to say. Its words are desk's own;
// nothing from the program's output is shown here.
export function TerminalBar({ status, notice, restarting, onRestart, onTakeBack }: BarProps) {
  if (status.kind === "unloaded") return <p className="terminal-bar">{status.text}</p>;
  const restart = (
    <button className="terminal-action" onClick={onRestart} disabled={restarting}>
      Restart
    </button>
  );
  if (status.kind === "exited") {
    const how = status.signal ? `by ${status.signal}` : `code ${status.code}`;
    return (
      <p className="terminal-bar">
        Exited ({how}) · {restart}
      </p>
    );
  }
  if (status.kind === "ended" || status.kind === "refused") {
    return (
      <p className="terminal-bar">
        {status.text} · {restart}
      </p>
    );
  }
  if (status.kind === "taken") {
    return (
      <p className="terminal-bar">
        Open in another tab.{" "}
        <button className="terminal-action" onClick={onTakeBack}>
          Take it back
        </button>
      </p>
    );
  }
  if (status.kind === "signed-out") return <p className="terminal-bar">Signed out.</p>;
  if (notice?.kind === "skipped") return <p className="terminal-bar">Skipped {megabytes(notice.bytes)} of output while this tab fell behind.</p>;
  if (notice?.kind === "dropped") return <p className="terminal-bar">Input dropped: the program isn't reading it.</p>;
  return null;
}

function megabytes(bytes: number): string {
  if (bytes < 1 << 20) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1 << 20)).toFixed(1)} MB`;
}
