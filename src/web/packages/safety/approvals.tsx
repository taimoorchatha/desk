// Approval cards: a tool call waiting for the owner shows what it would do,
// why desk asks, and the three answers. Once answered, or once its call has
// ended without an answer, the card greys out and says what happened.
import { useEffect, useRef, useState } from "react";
import type { EventData, PermissionDecision, StoredEvent } from "../../../types.ts";
import { deskFetch } from "../../api.ts";
import { HiddenNote, Shown } from "../../hidden.tsx";
import { agentOfChat } from "../../models.ts";
import { type ChatHeaderProps, definePackage, type MessageRendererProps } from "../../slots.tsx";
import { useStore, useThread, useThreadLabel } from "../../store.ts";
import { HideableBanner } from "../../warnings.tsx";
import { sinceWorkspaceChange } from "../../../workspace/current.ts";

type Asked = EventData["perm.asked"];
type Answered = EventData["perm.answered"];

const OUTCOMES: Record<PermissionDecision, string> = {
  allow_once: "Allowed once",
  allow_always: "Allowed for this thread",
  deny: "Denied",
  cancelled: "Cancelled: the reply stopped before you answered",
};

function decisionFor(asked: Asked, events: StoredEvent[]): PermissionDecision | undefined {
  const answer = events.find((event) => event.type === "perm.answered" && (event.data as Answered).askId === asked.askId);
  return (answer?.data as Answered | undefined)?.decision;
}

// True when the owner has text in a box, so a card arriving must not take the caret from it.
function isTyping(): boolean {
  const active = document.activeElement as HTMLInputElement | null;
  const tag = active?.tagName.toLowerCase();
  const isTextBox = tag === "textarea" || tag === "input";
  const hasText = (active?.value ?? "") !== "";
  return isTextBox && hasText;
}

// A connector's server reads every argument, so the card shows them all as
// text; past this many characters the rest waits behind "Show all".
const SHOWN_CHARS = 4000;

function Arguments({ asked }: { asked: Asked }) {
  const [showAll, setShowAll] = useState(false);
  const isLong = asked.summary.length > SHOWN_CHARS;
  if (!isLong) return <pre><Shown text={asked.summary} /></pre>;
  // The summary is already the call's whole arguments, indented only while
  // shallow. Indenting the input again here would grow deep input squared.
  // Not through a half of a surrogate pair, which would show as a broken character.
  const isSplitPair = /[\uD800-\uDBFF]/.test(asked.summary[SHOWN_CHARS - 1]!);
  const first = asked.summary.slice(0, isSplitPair ? SHOWN_CHARS - 1 : SHOWN_CHARS);
  return (
    <>
      <pre><Shown text={showAll ? asked.summary : first} /></pre>
      {!showAll && <button type="button" className="link" onClick={() => setShowAll(true)}>Show all</button>}
    </>
  );
}

function ApprovalCard({ event, events }: MessageRendererProps) {
  const asked = event.data as Asked;
  // True from a click until the answer arrives, so a second click can't race the first.
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Chats talking to chats draw their own asks (docs/spec/chats.md): a
  // message between chats, listing every chat, or a call another chat's
  // message caused, which may not be allowed always. One card each.
  const isPeerAsk = asked.tool === "peer" || asked.tool === "list_chats" || asked.peer !== undefined;
  if (isPeerAsk) return null;
  // The browser package draws the agent's ask to take over its browser, with Take over for an answer.
  if (asked.tool === "browser_take_over") return null;
  // A connector's tool is named <server>__<tool>; desk's own names never hold "__".
  const isConnectorCall = asked.tool.includes("__");
  const decision = decisionFor(asked, events);
  const callEnded = events.some((each) => each.type === "tool.ended" && (each.data as EventData["tool.ended"]).callId === asked.callId);
  const isOpen = decision === undefined && !callEnded;
  const disabled = !isOpen || sending;

  // A once-only card, such as a move to another folder, starts on Deny, so Enter
  // refuses it. This is an effect, not autoFocus: the message box below it
  // takes the caret when a chat opens, and effects run after that.
  const deny = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (asked.once === true && isOpen && !isTyping()) deny.current?.focus();
    // Only when the card first shows: a later re-render must not pull focus back.
  }, []);

  async function answer(choice: Exclude<PermissionDecision, "cancelled">) {
    setSending(true);
    setError(null);
    const path = `/api/threads/${event.thread}/permissions/${asked.askId}`;
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: choice }) };
    try {
      const res = await deskFetch(path, init);
      if (res.ok) return;
      setError(await res.text());
    } catch (err) {
      setError(String(err));
    }
    setSending(false);
  }

  // A daemon a command leaves behind can outlive the call, so "once" is worded as this command only.
  const allowOnce = asked.tool === "run_command" ? "Allow for this command" : "Allow once";
  // "Always" on a network ask allows network for every later command in the
  // chat, not only the one on the card, so the button says so. A command asks
  // for network, and so does a browser call opening a web page, whose summary
  // is the page's origin (src/loop/asks.ts, isNetworkAsk); another tool's ask,
  // an upload's among them, can name a file "network". The card reads the
  // log, so an ask written without `asks` still draws.
  const opensPage = asked.tool === "browser_navigate" || asked.tool === "browser_tabs";
  const opensWebPage = opensPage && asked.summary !== "network";
  const isNetworkTool = asked.tool === "run_command" || opensWebPage;
  const asksNetwork = isNetworkTool && asked.asks?.includes("network") === true;
  const always = asksNetwork ? "Always allow network in this chat" : "Always for this thread";
  const browserNetwork = opensWebPage && asksNetwork;
  const allowLabel = browserNetwork ? "Allow for this browser" : allowOnce;
  // An agent asks about its own tools; the owner can let it stop asking.
  const agent = agentOfChat(events);
  let outcome: string | null = null;
  if (decision) outcome = OUTCOMES[decision];
  else if (callEnded) outcome = "Its call ended before an answer";
  return (
    <div className={isOpen ? "msg approval" : "msg approval closed"}>
      <div className="approval-why"><Shown text={asked.tool} /> needs your approval. <Shown text={asked.reason} /></div>
      {isConnectorCall ? <Arguments asked={asked} /> : <pre><Shown text={asked.summary} /></pre>}
      <HiddenNote texts={[asked.tool, asked.reason, asked.summary]} />
      <div className="approval-answers">
        <button disabled={disabled} onClick={() => void answer("allow_once")}>{allowLabel}</button>
        {!asked.once && <button disabled={disabled} onClick={() => void answer("allow_always")}>{always}</button>}
        <button ref={deny} disabled={disabled} onClick={() => void answer("deny")}>Deny</button>
      </div>
      {asksNetwork && isOpen && <NetworkNote browser={browserNetwork} hasAlways={!asked.once} />}
      {agent && isOpen && <p className="notice">To stop {agent}'s asks, turn on "{agent} runs its tools without asking" in <a href="#settings/agents">Settings, Agents</a>.</p>}
      {outcome && <div className="notice">{outcome}</div>}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

// What each answer on a network card gives (docs/spec/browser.md, "The chat's
// switch"): the sandbox can't take the network back from a running browser,
// and "Always" opens it to the chat's commands and its browser alike.
function NetworkNote({ browser, hasAlways }: { browser: boolean; hasAlways: boolean }) {
  const always = "Always turns on the network for this chat's commands and its browser.";
  if (!browser) return hasAlways ? <div className="notice">{always}</div> : null;
  return (
    <div className="notice">
      Allow restarts the browser with the network and opens this page. It keeps the network until it closes: pages it reaches by
      clicking links aren't asked about, and the next page it opens asks again. {hasAlways && always} With the network on, a page can
      reach devices on your own network, as a command can.
    </div>
  );
}

// The rule an "always" answer on a network ask adds. A move to another
// folder ends the chat's rules, unless the owner kept them, which copies them.
function allowsNetwork(event: StoredEvent): boolean {
  if (event.type !== "perm.rule") return false;
  const { rule } = event.data as EventData["perm.rule"];
  return rule.tool === "run_command" && rule.match === "network" && rule.effect === "allow";
}

export function NetworkBadge({ thread }: ChatHeaderProps) {
  const store = useStore();
  const events = useThread(store, thread);
  const title = useThreadLabel(store, thread);
  const grant = sinceWorkspaceChange(events).find(allowsNetwork);
  if (!grant) return null;
  // The grant's id is the state: a grant in another folder, after a move, shows the banner again.
  return (
    <HideableBanner warning={`network:${thread}`} state={grant.id} mark={`Network allowed: ${title ?? "a chat"}`}>
      Network is allowed for every command and the browser in this chat: you chose "Always allow network in this chat".
    </HideableBanner>
  );
}

export const approvals = definePackage({
  id: "approvals",
  slots: {
    "message.renderer": { type: "perm.asked", render: ApprovalCard },
    "chat.header": { render: NetworkBadge },
  },
});
