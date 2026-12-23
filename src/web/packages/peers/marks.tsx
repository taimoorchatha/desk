// What a chat has going on with other chats: marks in the sidebar, and the
// chat's own switches in its header. The switches post to the peers route,
// the only writer of mutes and unpairs.
import { useState, useSyncExternalStore } from "react";
import { waitingMessages } from "../../../peers/release.ts";
import type { EventData, PeerPending, StoredEvent } from "../../../types.ts";
import { deskFetch } from "../../api.ts";
import { currentWorkspace } from "../../../workspace/current.ts";
import type { ChatHeaderProps, ComposerActionProps, ThreadMarkProps } from "../../slots.tsx";
import { useStore, useThread, useThreads, type Store } from "../../store.ts";

// waiting: messages held until the chat is free. asking: a question it asked
// is unanswered. sending: a note it sent still waits in the other chat.
export type PeerMarks = { waiting: number; asking: boolean; sending: boolean };

export function peerMarks(byThread: Map<string, StoredEvent[]>): Map<string, PeerMarks> {
  const marks = new Map<string, PeerMarks>();
  function markOf(thread: string): PeerMarks {
    const mark = marks.get(thread) ?? { waiting: 0, asking: false, sending: false };
    marks.set(thread, mark);
    return mark;
  }
  const stillWaiting = new Set<string>();
  const closed = new Set<string>();
  const sent: PeerPending[] = [];
  for (const [thread, events] of byThread) {
    const waiting = waitingMessages(events);
    for (const data of waiting) stillWaiting.add(data.message);
    if (waiting.length > 0) markOf(thread).waiting = waiting.length;
    for (const event of events) {
      if (event.type === "peer.pending") sent.push(event.data as PeerPending);
      const isClosing = event.type === "peer.answered" || event.type === "peer.withdrawn";
      if (isClosing) closed.add((event.data as { message: string }).message);
    }
  }
  for (const data of sent) {
    const isOpenAsk = data.kind === "ask" && !closed.has(data.message);
    const isWaitingSend = data.kind === "send" && stillWaiting.has(data.message);
    if (isOpenAsk) markOf(data.from.thread).asking = true;
    if (isWaitingSend) markOf(data.from.thread).sending = true;
  }
  return marks;
}

// Every sidebar row reads the same marks, so they're worked out once per change.
let cached: { from: Map<string, StoredEvent[]>; marks: Map<string, PeerMarks> } | undefined;
function marksNow(byThread: Map<string, StoredEvent[]>): Map<string, PeerMarks> {
  if (cached?.from !== byThread) cached = { from: byThread, marks: peerMarks(byThread) };
  return cached.marks;
}

// Any chat's events can change this chat's mark, but only a change to this
// chat's own mark re-renders it: a row for each of thousands of imported
// records reads the marks on every event.
export function ThreadMark({ thread }: ThreadMarkProps) {
  const store = useStore();
  const snapshot = () => JSON.stringify(marksNow(store.get().events).get(thread) ?? null);
  const mark = JSON.parse(useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot)) as PeerMarks | null;
  if (!mark) return null;
  const showSent = mark.sending && !mark.asking;
  return (
    <>
      {mark.asking && <span className="peer-mark" title="Waiting on another chat">asking</span>}
      {showSent && <span className="peer-mark" title="A note waits in another chat">sent</span>}
      {mark.waiting > 0 && <span className="peer-mark" title="Messages from other chats wait here">{mark.waiting} waiting</span>}
    </>
  );
}

// The origin Stop in this chat reaches, worked out as seam.originBegunIn does:
// its latest execution's, if that chain began here.
function latestOrigin(events: StoredEvent[], thread: string): string | undefined {
  const latest = events.findLast((event) => event.type === "execution.started");
  if (!latest) return undefined;
  const { executionId, peer } = latest.data as EventData["execution.started"];
  if (!peer) return executionId;
  return peer.originThread === thread ? peer.origin : undefined;
}

function runsFor(events: StoredEvent[], origin: string): boolean {
  const open = new Set<string>();
  for (const event of events) {
    const { executionId, peer } = event.data as EventData["execution.started"];
    if (event.type === "execution.started" && peer?.origin === origin) open.add(executionId);
    if (event.type === "execution.ended") open.delete(executionId);
  }
  return open.size > 0;
}

// Whether Stop would reach anything: a message of the chat's latest origin
// still waiting anywhere, or an execution running for it.
export function stopReaches(byThread: Map<string, StoredEvent[]>, thread: string): boolean {
  const origin = latestOrigin(byThread.get(thread) ?? [], thread);
  if (origin === undefined) return false;
  for (const events of byThread.values()) {
    const waits = waitingMessages(events).some((data) => data.origin === origin);
    if (waits || runsFor(events, origin)) return true;
  }
  return false;
}

// An idle chat whose chain still has work out keeps a Stop button; the
// composer shows its own while the chat runs.
export function ChainStop({ thread, running }: ComposerActionProps) {
  const store = useStore();
  useThreads(store);
  if (running || !stopReaches(store.get().events, thread)) return null;
  const stop = () => deskFetch(`/api/threads/${thread}/stop`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  return <button title="Withdraw what this chat asked other chats, and stop their work on it" onClick={() => void stop()}>Stop</button>;
}

// The latest pair mark this chat holds for each chat it paired with.
function pairMarks(events: StoredEvent[]): Map<string, StoredEvent> {
  const latest = new Map<string, StoredEvent>();
  for (const event of events) {
    const isMark = event.type === "peer.paired" || event.type === "peer.unpaired";
    if (isMark) latest.set((event.data as EventData["peer.unpaired"]).target, event);
  }
  return latest;
}

// The chats this one may message across workspaces without asking, counted
// as seam.mayReach does: the owner approved a pair of folders, so a pair
// holds only while both chats are in them. A pair from before chats could
// move names no folders, and holds only while neither has moved.
export function pairedTargets(events: StoredEvent[], byThread: Map<string, StoredEvent[]>): string[] {
  const moved = (list: StoredEvent[]) => list.some((event) => event.type === "thread.workspace_changed");
  const paired: string[] = [];
  for (const [target, mark] of pairMarks(events)) {
    if (mark.type !== "peer.paired") continue;
    const targetEvents = byThread.get(target) ?? [];
    const { workspaces } = mark.data as EventData["peer.paired"];
    const inApprovedFolders = workspaces?.sender === currentWorkspace(events) && workspaces?.target === currentWorkspace(targetEvents);
    const holds = workspaces ? inApprovedFolders : !moved(events) && !moved(targetEvents);
    if (holds) paired.push(target);
  }
  return paired;
}

// Hears a move of any chat this one paired with, and no other chat's events.
function usePartnerFolders(store: Store, events: StoredEvent[]): string {
  const partners = [...pairMarks(events).keys()];
  const snapshot = () => partners.map((id) => store.get().threads.get(id)?.workspace).join("\n");
  return useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot);
}

export function PeerHeader({ thread }: ChatHeaderProps) {
  const store = useStore();
  const events = useThread(store, thread);
  usePartnerFolders(store, events);
  const [error, setError] = useState<string | null>(null);
  const created = events.find((event) => event.type === "thread.created")?.data as EventData["thread.created"] | undefined;
  const takesMessages = (created?.tools ?? []).some((tool) => tool.name === "read_message");
  if (!takesMessages) return null;
  const muted = (events.findLast((event) => event.type === "peers.muted")?.data as EventData["peers.muted"] | undefined)?.on ?? false;

  async function post(body: { mute?: boolean; unpair?: string }) {
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const res = await deskFetch(`/api/threads/${thread}/peers`, init).catch((err) => new Response(String(err), { status: 599 }));
    setError(res.ok ? null : await res.text());
  }

  return (
    <div className="peer-header">
      <label>
        <input type="checkbox" checked={muted} onChange={(e) => void post({ mute: e.target.checked })} /> Mute messages from other chats
      </label>
      {pairedTargets(events, store.get().events).map((target) => (
        <span key={target} className="peer-pair">
          Messages chat {store.get().threads.get(target)?.title ?? target} without asking{" "}
          <button className="link" onClick={() => void post({ unpair: target })}>Remove</button>
        </span>
      ))}
      {error && <span className="error">{error}</span>}
    </div>
  );
}
