// The message box under a chat: Enter or Send sends or steers, Alt+Enter or
// Queue queues, and Stop ends a running reply. The unsent words survive a
// reload, a dev restart or closing the chat's tab.
import { useEffect, useState, type KeyboardEvent } from "react";
import type { Delivery, StoredEvent } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { deliveryForKey } from "../../delivery.ts";
import { contributionsOf, Slot, type Command, type CommandContext } from "../../slots.tsx";
import { useHeld, type Store } from "../../store.ts";
import { StopButton } from "../children/stop.tsx";
import "./composer.css";

type ComposerProps = { store: Store; thread: string; running: boolean; events: StoredEvent[]; autoFocus: boolean };

// sessionStorage rather than localStorage: a draft belongs to this browser tab,
// so two tabs on one thread don't overwrite each other's words.
// Tests render without a browser, where there is no sessionStorage.
function readDraft(thread: string): string {
  if (typeof sessionStorage === "undefined") return "";
  return sessionStorage.getItem(`desk.draft.${thread}`) ?? "";
}

function writeDraft(thread: string, text: string) {
  if (typeof sessionStorage === "undefined") return;
  if (text === "") sessionStorage.removeItem(`desk.draft.${thread}`);
  else sessionStorage.setItem(`desk.draft.${thread}`, text);
}

// A message stays in the stored draft until desk confirms it, in front of
// whatever was typed since, so a reload mid-send can't lose it.
function inFront(message: string, rest: string): string {
  return rest ? `${message}\n${rest}` : message;
}

function withoutSent(stored: string, message: string): string {
  if (stored === message) return "";
  if (stored.startsWith(`${message}\n`)) return stored.slice(message.length + 1);
  return stored;
}

// Sending the same words again after an unconfirmed send reuses its clientId,
// so if the first copy did reach desk, desk keeps only one.
function clientIdFor(thread: string, message: string): string {
  if (typeof sessionStorage === "undefined") return crypto.randomUUID();
  const earlier = JSON.parse(sessionStorage.getItem(`desk.unsent.${thread}`) ?? "null");
  if (earlier?.text === message) return earlier.clientId;
  const clientId = crypto.randomUUID();
  sessionStorage.setItem(`desk.unsent.${thread}`, JSON.stringify({ text: message, clientId }));
  return clientId;
}

function forgetUnsent(thread: string) {
  if (typeof sessionStorage === "undefined") return;
  sessionStorage.removeItem(`desk.unsent.${thread}`);
}

// "/<word> <args>" runs the command whose slash is <word>. Anything else, an
// unknown /word included, is sent as a message.
function slashCommand(message: string): { command: Command; args: string } | undefined {
  const match = /^\/(\S+)\s*([\s\S]*)$/.exec(message);
  if (!match) return undefined;
  const command = contributionsOf("command").find((each) => each.slash === match[1]) as Command | undefined;
  return command && { command, args: match[2]! };
}

// While a slash command is being typed, each command that fits says what it
// does, or one typed in full says what these args would do, if it can.
function slashHint(message: string, ctx: CommandContext): string {
  const word = /^\/(\S*)/.exec(message)?.[1];
  if (word === undefined) return "";
  const typed = slashCommand(message);
  const own = typed?.command.hint?.(ctx, typed.args);
  if (own) return own;
  const commands = (contributionsOf("command") as Command[]).filter((each) => each.slash?.startsWith(word));
  return commands.map((each) => `/${each.slash}: ${each.title}`).join(" · ");
}

function isTouchScreen(): boolean {
  if (typeof matchMedia === "undefined") return false;
  return matchMedia("(pointer: coarse)").matches;
}

export function Composer({ store, thread, running, events, autoFocus }: ComposerProps) {
  const held = useHeld(store, thread);
  const [text, setText] = useState(() => readDraft(thread));
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [posting, setPosting] = useState<string | null>(null);
  const touch = isTouchScreen();
  // A command's note answers the thread as it was, so it goes once the thread
  // moves on (the chat moved some other way, say) or the owner types again.
  useEffect(() => {
    setNote(null);
  }, [events.length]);

  async function post(path: string, body: unknown): Promise<boolean> {
    try {
      await postJson(path, body);
      setError(null);
      return true;
    } catch (err) {
      setError(String(err));
      return false;
    }
  }

  async function sendMessage(message: string, delivery: Delivery): Promise<boolean> {
    const clientId = clientIdFor(thread, message);
    const sent = await post(`/api/threads/${thread}/messages`, { text: message, clientId, delivery });
    if (sent) forgetUnsent(thread);
    return sent;
  }

  async function runCommand(command: Command, args: string): Promise<boolean> {
    try {
      setNote((await command.run({ store, thread }, args)) || null);
      setError(null);
      return true;
    } catch (err) {
      setError(String(err));
      return false;
    }
  }

  // One send at a time, so the stored draft is at most one message plus the box.
  // A command's text is kept the same way until it has run.
  async function send(delivery: Delivery) {
    const message = text.trim();
    if (!message || posting !== null) return;
    setPosting(message);
    setNote(null);
    setText("");
    writeDraft(thread, message);
    const slash = slashCommand(message);
    const sent = slash ? await runCommand(slash.command, slash.args) : await sendMessage(message, delivery);
    setPosting(null);
    if (sent) {
      writeDraft(thread, withoutSent(readDraft(thread), message));
      return;
    }
    // The stored draft already holds the message in front of what was typed since.
    setText((now) => inFront(message, now));
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    const key = { key: e.key, shiftKey: e.shiftKey, altKey: e.altKey, isComposing: e.nativeEvent.isComposing, coarsePointer: touch };
    const delivery = deliveryForKey(key);
    if (!delivery) return;
    e.preventDefault();
    void send(delivery);
  }

  function onChange(value: string) {
    setText(value);
    setNote(null);
    writeDraft(thread, posting === null ? value : inFront(posting, value));
    if (value !== "") store.typed(thread);
  }

  let hint = running
    ? "Enter steers this reply · Alt+Enter queues for after it · Shift+Enter for a new line"
    : "Enter sends · Shift+Enter for a new line";
  if (touch) hint = running ? "Send steers this reply · Queue waits until it ends" : "";
  const typingSlash = slashHint(text, { store, thread });
  if (typingSlash) hint = typingSlash;
  if (held) hint = held;
  const cantSend = held !== undefined || posting !== null || text.trim() === "";
  return (
    <div className="composer">
      {error && <p className="error">{error}</p>}
      {note && <p className="notice">{note}</p>}
      <textarea aria-label="Message" value={text} onChange={(e) => onChange(e.target.value)} onKeyDown={onKeyDown} placeholder="Message desk" autoFocus={autoFocus} disabled={held !== undefined} />
      <div className="composer-bar">
        <span className="hint">{hint}</span>
        <Slot name="composer.action" props={{ thread, running, events }} />
        <button className="send" disabled={cantSend} onClick={() => void send("steer")}>Send</button>
        {running && <button className="send" disabled={cantSend} onClick={() => void send("queue")}>Queue</button>}
        {running && <StopButton store={store} thread={thread} post={post} />}
      </div>
    </div>
  );
}
