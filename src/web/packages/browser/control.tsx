// The owner's turn at the agent's browser (GitHub issue #109). With the
// browser taken over, a click on the frame clicks that point of the page, keys
// and the wheel go to the page, and the bar has back, forward, reload, an
// address field and Hand back. Each input is a guarded POST that desk passes
// to the browser's host; the page is still only ever a JPEG here (invariant 6).
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";
import type { OwnerInput } from "../../../browser/owner-input.ts";
import type { BrowserView } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { IS_MAC } from "../../keys.ts";
import { jpegUrl } from "./screenshot.tsx";

const VIEWPORT = { width: 1280, height: 800 };
// The keys the host takes by name (src/browser/owner-input.ts); any other key
// that types a character is sent as text.
const NAMED_KEYS = new Set(["Enter", "Tab", "Shift+Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
// Letters typed while an input is on its way go with the next one, so typing
// keeps up, up to the most text one typed input takes (src/browser/owner-input.ts).
const MAX_JOINED = 1_000;
// The most a paste takes.
const MAX_PASTE = 10_000;
const MAX_WHEEL = 10_000;

const clampWheel = (delta: number) => Math.max(-MAX_WHEEL, Math.min(MAX_WHEEL, Math.round(delta)));

// One input at a time, in order, so the page gets keys as they were typed.
// onError gets the refusal, or null once an input goes through.
export function inputSender(thread: string, onError: (text: string | null) => void) {
  const waiting: OwnerInput[] = [];
  let sending = false;
  async function drain() {
    sending = true;
    while (waiting.length > 0) {
      try {
        await postJson(`/api/threads/${thread}/browser/input`, waiting.shift());
        onError(null);
      } catch (err) {
        onError(String(err));
      }
    }
    sending = false;
  }
  return (input: OwnerInput) => {
    const last = waiting.at(-1);
    const joinsText = input.kind === "text" && last?.kind === "text" && last.text.length + input.text.length <= MAX_JOINED;
    if (joinsText) last.text += input.text;
    else if (input.kind === "wheel" && last?.kind === "wheel") Object.assign(last, { dx: clampWheel(last.dx + input.dx), dy: clampWheel(last.dy + input.dy) });
    else waiting.push(input);
    if (!sending) void drain();
  };
}

// The frame's point in the page's own 1280×800 pixels, whatever size it shows at.
export function pagePoint(event: Pick<MouseEvent<HTMLElement>, "clientX" | "clientY" | "currentTarget">): { x: number; y: number } {
  const box = event.currentTarget.getBoundingClientRect();
  const scale = (offset: number, shown: number, size: number) => Math.max(0, Math.min(size - 1, Math.round((offset / shown) * size)));
  return { x: scale(event.clientX - box.left, box.width, VIEWPORT.width), y: scale(event.clientY - box.top, box.height, VIEWPORT.height) };
}

type KeyPress = Pick<KeyboardEvent, "key" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey"> & { getModifierState?: (key: "AltGraph") => boolean };

// Shortcuts with Cmd or Ctrl stay desk's and the owner's browser's own. A
// layout types some characters with a modifier, as src/web/keys.ts knows: on a
// Mac, Option without Cmd or Ctrl (@, [ and | on a German Mac); elsewhere
// AltGr, which Windows reports as Ctrl and Alt together. Those go as text.
export function keyInput(event: KeyPress, isMac = IS_MAC): OwnerInput | undefined {
  const typesCharacter = [...event.key].length === 1;
  const isOption = isMac && event.altKey && !event.metaKey && !event.ctrlKey;
  const isAltGr = !isMac && !event.metaKey && (event.getModifierState?.("AltGraph") === true || (event.ctrlKey && event.altKey));
  if (typesCharacter && (isOption || isAltGr)) return { kind: "text", text: event.key };
  const isShortcut = event.metaKey || event.ctrlKey || event.altKey;
  if (isShortcut) return undefined;
  const key = event.key === "Tab" && event.shiftKey ? "Shift+Tab" : event.key;
  if (NAMED_KEYS.has(key)) return { kind: "key", key } as OwnerInput;
  return typesCharacter ? { kind: "text", text: event.key } : undefined;
}

// An address typed without its scheme is a web page, as in a browser's bar.
const addressOf = (typed: string) => (/^[a-z][a-z0-9+.-]*:/i.test(typed) ? typed : `https://${typed}`);

export function OwnerControls({ thread, view, onHandBack }: { thread: string; view: BrowserView; onHandBack: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const [handingBack, setHandingBack] = useState(false);
  const send = useMemo(() => inputSender(thread, setError), [thread]);
  const frame = useRef<HTMLDivElement>(null);

  // Native, not React's onWheel, which can't stop desk's own page scrolling too.
  useEffect(() => {
    const node = frame.current;
    if (!node) return;
    node.focus();
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const scale = event.deltaMode === 1 ? 40 : 1;
      send({ kind: "wheel", dx: clampWheel(event.deltaX * scale), dy: clampWheel(event.deltaY * scale) });
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, [send]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const input = keyInput(event);
    if (!input) return;
    event.preventDefault();
    event.stopPropagation();
    send(input);
  }

  function onPaste(event: ClipboardEvent<HTMLDivElement>) {
    const text = event.clipboardData.getData("text/plain");
    event.preventDefault();
    if (text) send({ kind: "paste", text: text.slice(0, MAX_PASTE) });
  }

  function go(event: FormEvent) {
    event.preventDefault();
    const typed = address.trim();
    if (!typed) return;
    send({ kind: "open", url: addressOf(typed) });
    setAddress("");
    frame.current?.focus();
  }

  // Disabled while its request is on its way, so a double click sends one.
  async function handBack() {
    if (handingBack) return;
    setHandingBack(true);
    try {
      await postJson(`/api/threads/${thread}/browser/hand-back`, {});
      onHandBack();
    } catch (err) {
      setError(String(err));
      setHandingBack(false);
    }
  }

  const url = jpegUrl(view.jpeg);
  const current = view.tabs.find((tab) => tab.id === view.current);
  return (
    <div className="browser-owner">
      <p className="notice">You have the browser. The agent waits until you hand it back, and never sees what you type here.</p>
      <div className="browser-bar">
        <button aria-label="Back" onClick={() => send({ kind: "go", go: "back" })}>←</button>
        <button aria-label="Forward" onClick={() => send({ kind: "go", go: "forward" })}>→</button>
        <button aria-label="Reload" onClick={() => send({ kind: "go", go: "reload" })}>↻</button>
        <form className="browser-address" onSubmit={go}>
          <input aria-label="Go to an address" placeholder={current?.url ?? "An address"} value={address} onChange={(event) => setAddress(event.target.value)} />
        </form>
        <button disabled={handingBack} onClick={() => void handBack()}>Hand back</button>
      </div>
      <div ref={frame} className="browser-frame" tabIndex={0} role="application" aria-label="The chat's browser: click and type here" onClick={(event) => send({ kind: "click", ...pagePoint(event) })} onKeyDown={onKeyDown} onPaste={onPaste}>
        {url ? <img src={url} alt="The chat's browser, as it is now" draggable={false} /> : <p className="notice">desk couldn't show this frame: it isn't a JPEG.</p>}
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
