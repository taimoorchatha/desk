// One thread's chat: its messages in the order the model saw them, the reply
// being written, and the composer.
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type UIEvent } from "react";
import { agentName } from "../../../agents/names.ts";
import { branchOf } from "../../../branches/view.ts";
import { replyText } from "../../../llm/content.ts";
import { conversationOrder } from "../../../loop/request.ts";
import { providerOf } from "../../../llm/providers.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { providerName, useModels, useProviders } from "../../models.ts";
import { StreamingMarkdown } from "../../markdown.tsx";
import { Slot, type ChatPanelProps, type MessageRendererProps, type TimelineIndex } from "../../slots.tsx";
import { TabThreadContext, useLive, useRunning, useThreadKind, useView, useWorkspace, type Store } from "../../store.ts";
import { useBranchLabel } from "../../branch-labels.ts";
import { jumpDone, showJump, useJump } from "../../jump.ts";
import "./chat.css";
import { ConnectorsMenu } from "./connectors.tsx";
import { Composer } from "./composer.tsx";

// A long thread renders only its newest events, so each new event costs the
// same however long the thread is. The reader can ask for more.
const WINDOW = 200;
// A jump to an older message shows this many rows on each side of it.
const AROUND = 100;

// An imported record takes no messages, so a package draws it as a panel of
// kind "record" instead (docs/spec/import.md, decision 9).
export function Chat(props: ChatPanelProps) {
  const isRecord = useThreadKind(props.store, props.thread) === "imported";
  if (isRecord) return <Slot name="panel" keyedBy="record" props={props} fallback={RecordOff} />;
  return <ChatView {...props} />;
}

function RecordOff() {
  return <p className="empty">This chat was imported. Turn the import package on in Settings to read it.</p>;
}

// A shell with several chats on screen says which one takes the caret when it appears.
function ChatView({ store, thread, autoFocus = true }: ChatPanelProps) {
  // For a branch, the parent's history up to the fork, then its own.
  const events = useView(store, thread);
  const running = useRunning(store, thread);
  const workspace = useWorkspace(store, thread);
  const { shown, index } = useMemo(() => {
    const shown = displayOrder(events);
    return { shown, index: timelineIndex(shown) };
  }, [events]);
  const list = useRef<HTMLDivElement>(null);
  // Measured on scroll, before new content arrives, so reading it after a render
  // tells whether the reader was at the bottom rather than whether they still are.
  const atBottom = useRef(true);
  // The list's height when last measured. Events that draw nothing below the
  // reader (a rename, a redaction) leave it unchanged, so they aren't news.
  const seenHeight = useRef(0);
  // Content arrived below while the reader was scrolled up.
  const [hasNew, setHasNew] = useState(false);
  // The last row shown after a jump to an older message; null shows every
  // row to the newest. While it is set the reader is never at the bottom.
  const [until, setUntil] = useState<string | null>(null);
  function onScroll(e: UIEvent<HTMLDivElement>) {
    const view = e.currentTarget;
    seenHeight.current = view.scrollHeight;
    const isAtEnd = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
    atBottom.current = isAtEnd && until === null;
    if (atBottom.current) setHasNew(false);
  }
  // Only the message box scrolls. scrollIntoView would also scroll every
  // scrolling ancestor, such as the list a row of the list layout sits in.
  function scrollToEnd() {
    const box = list.current;
    if (box) box.scrollTop = box.scrollHeight;
  }
  const onGrow = useCallback(() => {
    const height = list.current?.scrollHeight ?? 0;
    const grew = height > seenHeight.current;
    seenHeight.current = height;
    if (!atBottom.current) {
      if (grew) setHasNew(true);
      return;
    }
    scrollToEnd();
  }, []);
  function jumpToLatest() {
    atBottom.current = true;
    setHasNew(false);
    setUntil(null);
    scrollToEnd();
  }
  // The rows below a jump's window arrive with the render, so the scroll waits for it.
  useLayoutEffect(() => {
    if (until === null && atBottom.current) scrollToEnd();
  }, [until]);
  // The newest finished reply that arrived while this chat was open: the only
  // thing a screen reader announces. Making the whole list a live region read
  // out the history as it loaded, earlier messages, and every button label.
  const [announcedId, setAnnouncedId] = useState<string | null>(null);
  // The owner's own message always comes into view, even sent while scrolled up.
  const seenCount = useRef(events.length);
  useEffect(() => {
    // A chat opened before the first sync gets the whole history in one go;
    // that isn't news, and its old messages mustn't undo a search hit's jump.
    const wasLoaded = seenCount.current > 0;
    const arrived = events.slice(seenCount.current);
    seenCount.current = events.length;
    const isOwnerSending = wasLoaded && arrived.some(isOwnersMessage);
    // Below a window cut short by a jump nothing is drawn, so the list can't
    // grow to tell onGrow; a message or a reply starting there is news.
    const isNewsBelowCut = wasLoaded && until !== null && arrived.some(isNews);
    if (isOwnerSending) {
      atBottom.current = true;
      setHasNew(false);
      setUntil(null);
    } else if (isNewsBelowCut) {
      setHasNew(true);
    }
    const newestReply = arrived.findLast((event) => textOfReply(event) !== "");
    if (wasLoaded && newestReply) setAnnouncedId(newestReply.id);
    onGrow();
  }, [events.length, onGrow]);

  const [size, setSize] = useState(WINDOW);
  // While the reader is scrolled up the window keeps its first row, so rows
  // don't drop off the top under them. At the bottom it slides.
  const firstShown = useRef<string | null>(null);
  let start = Math.max(0, shown.length - size);
  const frozenAt = firstShown.current === null ? undefined : index.position.get(firstShown.current);
  const isFrozen = !atBottom.current && frozenAt !== undefined;
  if (isFrozen) start = Math.min(start, frozenAt);
  firstShown.current = shown[start]?.id ?? null;
  const untilAt = until === null ? undefined : index.position.get(until);
  const end = untilAt === undefined ? shown.length : untilAt + 1;
  const showLater = () => {
    const laterAt = end - 1 + WINDOW;
    setUntil(laterAt < shown.length - 1 ? shown[laterAt]!.id : null);
  };
  // For a jump into what the chat.before slot draws, above the first row.
  const showStart = () => {
    atBottom.current = false;
    firstShown.current = shown[0]?.id ?? null;
    setUntil(shown.length > WINDOW ? shown[WINDOW - 1]!.id : null);
  };

  // A jump (a search hit) first moves the window to the rows around its
  // message, if they aren't shown, then scrolls to it once they are drawn.
  const jump = useJump(thread);
  useLayoutEffect(() => {
    const at = jump && index.position.get(jump.eventId);
    // Not here yet: the chat is still loading.
    if (at === undefined) return;
    atBottom.current = false;
    const isShown = at >= start && at < end;
    if (!isShown) {
      firstShown.current = shown[Math.max(0, at - AROUND)]!.id;
      const lastAt = at + AROUND;
      setUntil(lastAt < shown.length - 1 ? shown[lastAt]!.id : null);
      return;
    }
    // Taken first, so a row that makes marking throw can't leave the jump
    // waiting to throw again each time this chat opens.
    jumpDone(jump!);
    const box = list.current;
    if (box) showJump(box, jump!);
    // So the history that just loaded isn't taken for news below.
    seenHeight.current = box?.scrollHeight ?? 0;
    setHasNew(false);
  });
  const thinkingSince = running ? openThinking(shown, index) : null;
  // `some` stops at the first message, which in a used thread is near the start.
  const hasMessages = events.some((event) => event.type === "msg.user" || event.type === "msg.assistant");
  // No events yet means the thread is still loading, not empty.
  const isEmpty = events.length > 0 && !running && !hasMessages;
  // Read from the current events, so a redacted reply leaves the hidden copy too.
  const announcedAt = announcedId === null ? undefined : index.position.get(announcedId);
  const announced = announcedAt === undefined ? "" : textOfReply(shown[announcedAt]!);

  // The first event stored in this thread; for a branch, what comes before it was inherited.
  const ownStart = shown.find((event) => event.thread === thread)?.id;
  const branch = branchOf(events);
  const agent = agentName(providerOfChat(events));
  return (
    <TabThreadContext.Provider value={thread}>
      <Slot name="chat.header" props={{ thread }} />
      {agent && <p className="notice agent-line">Runs on {agent}, with its own tools and history.</p>}
      {/* Keyed, so a reply that repeats the last one's words is still a new node and still announced. */}
      <div className="chat-announcer" aria-live="polite">
        <span key={announcedId}>{announced}</span>
      </div>
      <div className="messages" ref={list} onScroll={onScroll}>
        <Slot name="chat.before" props={{ store, thread, atStart: start === 0, showStart }} />
        {isEmpty && <EmptyThread workspace={workspace} />}
        {start > 0 && <button className="earlier" onClick={() => setSize(shown.length - start + WINDOW)}>Show earlier messages</button>}
        {shown.slice(start, end).map((event) => (
          <Fragment key={event.id}>
            {branch && event.id === ownStart && <BranchDivider store={store} thread={thread} root={branch.chat} parent={branch.from} />}
            <Row event={event} events={shown} store={store} index={index} />
          </Fragment>
        ))}
        {end < shown.length && <button className="earlier" onClick={showLater}>Show later messages</button>}
        {end === shown.length && <LiveReply store={store} thread={thread} onGrow={onGrow} thinkingSince={thinkingSince} />}
        {hasNew && <button className="jump-latest" onClick={jumpToLatest}>New messages ↓</button>}
        {!hasNew && end < shown.length && <button className="jump-latest" onClick={jumpToLatest}>Latest messages ↓</button>}
      </div>
      {!agent && <ConnectorsMenu thread={thread} events={events} running={running} />}
      <ComposerOrNotice store={store} thread={thread} running={running} events={events} autoFocus={autoFocus} />
    </TabThreadContext.Provider>
  );
}

type ComposerProps = Parameters<typeof Composer>[0];

function providerOfChat(events: StoredEvent[]): string {
  const created = events.find((event) => event.type === "thread.created");
  return created ? providerOf(created.data as EventData["thread.created"]) : "anthropic";
}

// A Claude chat, and a chat before its first event arrives, never ask for the
// provider list; a chat on another provider takes no message while that
// provider isn't set up, though everything it said stays readable.
function ComposerOrNotice(props: ComposerProps) {
  const provider = providerOfChat(props.events);
  if (provider === "anthropic") return <Composer {...props} />;
  if (agentName(provider)) return <ComposerOnAgent {...props} provider={provider} />;
  return <ComposerOnProvider {...props} provider={provider} />;
}

// The model list holds an agent only while it is switched on and found
// (docs/spec/acp.md, decision 8). An empty list is not loaded yet.
function ComposerOnAgent({ provider, ...props }: ComposerProps & { provider: string }) {
  const models = useModels();
  const isGone = models.length > 0 && !models.some((model) => model.provider === provider);
  if (!isGone) return <Composer {...props} />;
  return (
    <div className="composer">
      <p className="notice">
        This chat's agent, {agentName(provider)}, isn't available. Turn it on in Settings, <a href="#settings/agents">Agents</a>.
      </p>
    </div>
  );
}

function ComposerOnProvider({ provider, ...props }: ComposerProps & { provider: string }) {
  const providers = useProviders();
  const isGone = providers !== null && !providers.endpoints.some((endpoint) => endpoint.id === provider);
  if (!isGone) return <Composer {...props} />;
  return (
    <div className="composer">
      <p className="notice">
        This chat's provider, {providerName(provider, providers)}, isn't set up, so it takes no messages. Add it under <a href="#settings/providers">Model providers</a> in Settings to carry on.
      </p>
    </div>
  );
}

type DividerProps = { store: Store; thread: string; root: string; parent: string };

// Titles are the owner's or the model's words, so they show as text.
function BranchDivider({ store, thread, root, parent }: DividerProps) {
  const title = useBranchLabel(store, thread);
  const parentTitle = useBranchLabel(store, parent);
  return (
    <div className="branch-divider" role="separator">
      ⑂ Branch "{title}" starts here · from <a href={`#t-${parent}`}>{parent === root ? "main" : parentTitle}</a>
    </div>
  );
}

const EXAMPLES = ["What does this project do, and how is it laid out?", "Find the TODO comments here and list them by file."];

function EmptyThread({ workspace }: { workspace: string | undefined }) {
  return (
    <div className="msg empty-thread">
      {workspace && <p>This chat works in <code>{workspace}</code>.</p>}
      <p>Try asking:</p>
      <ul>
        {EXAMPLES.map((example) => <li key={example}>{example}</li>)}
      </ul>
    </div>
  );
}

function isOwnersMessage(event: StoredEvent): boolean {
  return event.type === "msg.user" && !(event.data as EventData["msg.user"]).from;
}

function isNews(event: StoredEvent): boolean {
  return event.type === "msg.user" || event.type === "msg.assistant" || event.type === "execution.started";
}

// A tool step without words has no text, so it isn't a finished reply.
function textOfReply(event: StoredEvent): string {
  if (event.type !== "msg.assistant") return "";
  return replyText((event.data as EventData["msg.assistant"]).content, "\n\n");
}

// A row renders again only when its own props change, so the chat around it
// can re-render without redrawing the whole history.
const Row = memo(function Row(props: MessageRendererProps) {
  return <Slot name="message.renderer" keyedBy={props.event.type} props={props} />;
});

// The reply being written. It alone hears each streamed token, so a token
// re-renders this and nothing else in the chat.
type LiveReplyProps = { store: Store; thread: string; onGrow: () => void; thinkingSince: number | null };

function LiveReply({ store, thread, onGrow, thinkingSince }: LiveReplyProps) {
  const live = useLive(store, thread);
  useEffect(onGrow, [live?.text, onGrow]);
  // A status (a retry's wait, a rate limit) says more than "Thinking", so it wins.
  const isThinking = thinkingSince !== null && !live?.text && !live?.status;
  if (isThinking) return <ThinkingLine since={thinkingSince} />;
  if (!live) return null;
  return (
    <div className="msg">
      <StreamingMarkdown text={live.text} />
      <span className="caret" />
      {live.status && <div className="status">{live.status}</div>}
    </div>
  );
}

// So a blank wait before the first word, or between steps, shows that the
// model is working. It ticks on its own, re-rendering only itself.
function ThinkingLine({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <div className="msg">
      <div className="status">Thinking… {seconds}s</div>
    </div>
  );
}

// When the open execution started, in ms, or null if none is open or one of
// its tool steps is still running (the step shows that itself).
function openThinking(events: StoredEvent[], index: TimelineIndex): number | null {
  const open = index.startedOpen.at(-1);
  if (!open) return null;
  for (let i = index.position.get(open.id)!; i < events.length; i++) {
    const event = events[i]!;
    if (event.type !== "tool.started") continue;
    const callId = (event.data as EventData["tool.started"]).callId;
    if (!index.endedByCall.has(callId)) return null;
  }
  // An event's time is a clock string that starts with its milliseconds.
  return parseInt(open.at, 10);
}

export function timelineIndex(events: StoredEvent[]): TimelineIndex {
  const index: TimelineIndex = { position: new Map(), endedByCall: new Map(), endedByExecution: new Map(), repliesByExecution: new Map(), startedOpen: [] };
  const started: StoredEvent[] = [];
  events.forEach((event, position) => {
    index.position.set(event.id, position);
    const data = event.data as { executionId: string; callId: string };
    if (event.type === "tool.ended" && !index.endedByCall.has(data.callId)) index.endedByCall.set(data.callId, event);
    if (event.type === "execution.ended" && !index.endedByExecution.has(data.executionId)) index.endedByExecution.set(data.executionId, event);
    if (event.type === "execution.started") started.push(event);
    if (event.type !== "msg.assistant") return;
    const replies = index.repliesByExecution.get(data.executionId) ?? [];
    replies.push(event);
    index.repliesByExecution.set(data.executionId, replies);
  });
  index.startedOpen = started.filter((event) => !index.endedByExecution.has((event.data as EventData["execution.started"]).executionId));
  return index;
}

// Messages appear in the order the model saw them. Any other event follows the
// newest reply of its execution logged before it, so a notice stays with its
// reply; without one it follows everything logged before it. That is the
// earlier-logged event shown last, not the one logged last, because a reply can
// be shown above a message logged before it. Events that conversationOrder
// leaves out (such as a queued message) also land by log position.
export function displayOrder(events: StoredEvent[]): StoredEvent[] {
  const ordered = conversationOrder(events);
  const shownAt = new Map(ordered.map((event, index) => [event.id, index]));
  const leading: StoredEvent[] = [];
  const following = new Map<string, StoredEvent[]>();
  const newestReplyByExecution = new Map<string, string>();
  let lastShownIndex = -1;

  for (const event of events) {
    const executionId = (event.data as { executionId?: string } | null)?.executionId;
    const index = shownAt.get(event.id);
    if (index !== undefined) {
      lastShownIndex = Math.max(lastShownIndex, index);
      if (event.type === "msg.assistant" && executionId) newestReplyByExecution.set(executionId, event.id);
      continue;
    }
    const reply = executionId ? newestReplyByExecution.get(executionId) : undefined;
    const anchor = reply ?? ordered[lastShownIndex]?.id;
    if (!anchor) {
      leading.push(event);
      continue;
    }
    const after = following.get(anchor) ?? [];
    after.push(event);
    following.set(anchor, after);
  }
  return [...leading, ...ordered.flatMap((event) => [event, ...(following.get(event.id) ?? [])])];
}
