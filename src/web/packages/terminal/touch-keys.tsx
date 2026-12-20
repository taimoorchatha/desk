// The touch key row (docs/spec/terminal.md, TMN): Esc, Tab, a sticky Ctrl,
// arrows and Done under the screen, on a touch screen under 640 px wide. A
// phone keyboard has none of these keys.
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import "./touch-keys.css";

export type TouchKey = "Esc" | "Tab" | "Up" | "Down" | "Left" | "Right";

const TOUCH_SCREEN = "(max-width: 639px) and (pointer: coarse)";
const ARROW_LETTERS = { Up: "A", Down: "B", Right: "C", Left: "D" } as const;

// The bytes a key sends. Arrows change with the program's cursor-keys mode.
export function keyBytes(key: TouchKey, isAppCursor: boolean): string {
  if (key === "Esc") return "\x1b";
  if (key === "Tab") return "\t";
  return `\x1b${isAppCursor ? "O" : "["}${ARROW_LETTERS[key]}`;
}

// What Ctrl turns the next input into: a letter or one of @[\]^_ becomes its
// control character, an arrow gains the Ctrl modifier, anything else (a
// paste, a word from the keyboard's suggestions) goes through unchanged.
export function withCtrl(data: string): string {
  const arrow = data.match(/^\x1b[O[]([A-D])$/);
  if (arrow) return `\x1b[1;5${arrow[1]}`;
  const isOneKey = data.length === 1;
  const isControllable = isOneKey && /[a-zA-Z@[\\\]^_]/.test(data);
  if (!isControllable) return data;
  return String.fromCharCode(data.toUpperCase().charCodeAt(0) & 0x1f);
}

// Ctrl stays armed until the next input, from this row or the keyboard. The
// ref lets xterm.js's long-lived data handler read the current state.
export function useStickyCtrl() {
  const [isArmed, setArmed] = useState(false);
  const armed = useRef(false);
  const toggle = useCallback(() => {
    armed.current = !armed.current;
    setArmed(armed.current);
  }, []);
  const apply = useCallback((data: string) => {
    if (!armed.current) return data;
    armed.current = false;
    setArmed(false);
    return withCtrl(data);
  }, []);
  return { isArmed, toggle, apply };
}

function subscribeToScreen(onChange: () => void) {
  if (typeof matchMedia !== "function") return () => {};
  const query = matchMedia(TOUCH_SCREEN);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

export function useTouchScreen(): boolean {
  const isNow = () => typeof matchMedia === "function" && matchMedia(TOUCH_SCREEN).matches;
  return useSyncExternalStore(subscribeToScreen, isNow, () => false);
}

type Props = { isCtrlArmed: boolean; onCtrl: () => void; onKey: (key: TouchKey) => void; onDone: () => void };

const ARROWS: { key: TouchKey; label: string; name: string }[] = [
  { key: "Left", label: "←", name: "Left arrow" },
  { key: "Down", label: "↓", name: "Down arrow" },
  { key: "Up", label: "↑", name: "Up arrow" },
  { key: "Right", label: "→", name: "Right arrow" },
];

export function TouchKeys({ isCtrlArmed, onCtrl, onKey, onDone }: Props) {
  // A tap on a button would take focus from the screen and close the phone's keyboard.
  const keepFocus = (event: { preventDefault(): void }) => event.preventDefault();
  return (
    <div className="terminal-touch-keys" role="toolbar" aria-label="Terminal keys" onMouseDown={keepFocus}>
      <button onClick={() => onKey("Esc")}>Esc</button>
      <button onClick={() => onKey("Tab")}>Tab</button>
      <button aria-pressed={isCtrlArmed} onClick={onCtrl}>
        Ctrl
      </button>
      {ARROWS.map((arrow) => (
        <button key={arrow.key} aria-label={arrow.name} onClick={() => onKey(arrow.key)}>
          {arrow.label}
        </button>
      ))}
      <button className="terminal-touch-done" onClick={onDone}>
        Done
      </button>
    </div>
  );
}
