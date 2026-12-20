// One terminal, drawn in its tab by xterm.js (docs/spec/terminal.md, decisions
// 4, 6 and 9). The terminal runs on desk; its screen (screen.ts) attaches while
// it is shown and detaches when its pane is minimized or its box has no size,
// so a terminal nobody looks at costs the page nothing.
import { useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";
import { leave, TerminalKeyBar, useLeaveGuard, type KeyBar } from "./keys.tsx";
import { endTerminal, rememberRestart, restartedAs, startTerminal, type Notice, type TerminalStatus } from "./socket.ts";
import { loadXterm, openScreen, parkScreen, takeParkedScreen, type Screen, type ScreenView } from "./screen.ts";
import { keyBytes, TouchKeys, useStickyCtrl, useTouchScreen, type TouchKey } from "./touch-keys.tsx";
import "./view.css";
import "./terminal.css";

type TerminalPanelProps = { id: string; folder: string; autoFocus?: boolean };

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
  const screenRef = useRef<Screen>(undefined);
  // Who parked a screen: screen.ts hands it only to another view, the moved tab's new one.
  const owner = useRef({});
  const isTouchScreen = useTouchScreen();
  const ctrl = useStickyCtrl();
  useLeaveGuard(status.kind === "running");

  useEffect(() => {
    let isGone = false;
    let screen: Screen | null = null;
    const view: ScreenView = {
      box: box.current!,
      autoFocus,
      grid,
      status: setStatus,
      notice: setNotice,
      keyBar: setKeyBar,
      bell: () => {
        setBelling(true);
        clearTimeout(bellTimer.current);
        bellTimer.current = setTimeout(() => setBelling(false), BELL_FLASH_MS);
      },
      copyRequest: setCopyAsk,
      linkHover: setLinkAddress,
      typed: ctrl.apply,
    };

    // A tab moved to another pane finds its screen still running.
    const moved = takeParkedScreen(tab, id, owner.current);
    if (moved) {
      moved.show(view);
      screen = moved;
      screenRef.current = moved;
    } else {
      loadXterm().then(
        (xterm) => {
          if (isGone || !box.current) return;
          screen = openScreen(xterm, tab, id, view);
          screenRef.current = screen;
        },
        (err: unknown) => setStatus({ kind: "unloaded", text: `The terminal couldn't load: ${String(err)}` }),
      );
    }

    return () => {
      isGone = true;
      // A new shell (Restart) or a new attach must not inherit the old program's question or flash.
      clearTimeout(bellTimer.current);
      setBelling(false);
      setCopyAsk(null);
      setLinkAddress(null);
      screenRef.current = undefined;
      if (screen) parkScreen(tab, owner.current, screen);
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

  function answerCopy(): void {
    setCopyAsk(null);
    screenRef.current?.copyAnswered();
  }

  // Through the terminal's own input, so Ctrl armed on the row applies to these too.
  function pressTouchKey(key: TouchKey): void {
    const term = screenRef.current?.term;
    if (term) term.input(keyBytes(key, term.modes.applicationCursorKeysMode));
  }

  const isDimmed = status.kind !== "running" && status.kind !== "connecting";
  const className = ["terminal", isDimmed && "dimmed", isBelling && "belling"].filter(Boolean).join(" ");
  return (
    <div className={className}>
      <TerminalBar status={status} notice={notice} restarting={restarting} onRestart={() => void restart()} onTakeBack={() => setAttempt((n) => n + 1)} />
      {copyAsk !== null && <CopyBar text={copyAsk} onDone={answerCopy} />}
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
