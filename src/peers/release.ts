// When a message from another chat goes in. Pure functions of one thread's
// events, so the reply loop decides from the log alone.
import type { EventData, PeerPending, PeerStart, StoredEvent } from "../types.ts";

// Messages stored for this thread that are neither released nor withdrawn,
// oldest first. A released one has a msg.user that names it in `from`.
export function waitingMessages(events: StoredEvent[]): PeerPending[] {
  const done = new Set<string>();
  for (const event of events) {
    const released = event.type === "msg.user" ? (event.data as EventData["msg.user"]).from?.peer : undefined;
    if (released !== undefined) done.add(released);
    if (event.type === "peer.withdrawn") done.add((event.data as EventData["peer.withdrawn"]).message);
  }
  const pending = events.filter((event) => event.type === "peer.pending").map((event) => event.data as PeerPending);
  return pending.filter((data) => !done.has(data.message));
}

// desk's line for a released message: ids only, so the model learns that a
// message arrived without reading its text, and a later rename changes nothing.
export function releaseLine(data: PeerPending): string {
  const asks = data.kind === "ask" ? "asks you a question" : `answered your question ${data.inReplyTo}`;
  const what = data.kind === "send" ? "sent you a message" : asks;
  return `[desk] Chat ${data.from.thread} ${what}, message ${data.message}. It's from another chat, not from the owner. Read it with read_message.`;
}

// The oldest waiting message, as the msg.user that takes it in and the peer
// its execution works for. None while the owner is typing in this chat.
export function nextRelease(events: StoredEvent[], typing: boolean): { user: EventData["msg.user"]; peer: PeerStart } | undefined {
  if (typing) return undefined;
  const next = waitingMessages(events)[0];
  if (!next) return undefined;
  const user = { text: releaseLine(next), clientId: `peer-${next.message}`, from: { peer: next.message } };
  const { message, kind, origin, originThread, hops } = next;
  const peer: PeerStart = { message, kind, sender: next.from.thread, origin, originThread, hops };
  // Where the chain began stays pinned through every execution that works for it.
  if (next.originWorkspace) peer.originWorkspace = next.originWorkspace;
  return { user, peer };
}

function outcomeOf(ended: EventData["execution.ended"] | undefined): string {
  if (!ended || ended.outcome === "cut") return "cut";
  if (ended.outcome === "stopped") return "stopped before answering";
  // The error names the owner's limit after these words; older logs hold the bare words.
  if (ended.error?.startsWith("step limit reached")) return "step limit";
  if (ended.outcome === "done" && ended.error !== undefined) return "cut";
  return ended.outcome;
}

// The answer to a question, from every execution that worked on it. If an
// owner message entered any of them, the answer says only that, so the
// owner's words never travel to another chat by accident.
export function answerText(events: StoredEvent[], question: string, chat: { id: string; title: string }): string {
  const executions = new Set<string>();
  let working = false;
  let ownerJoined = false;
  let steps = 0;
  let tokens = 0;
  let last: EventData["msg.assistant"] | undefined;
  let ended: EventData["execution.ended"] | undefined;
  for (const event of events) {
    const data = event.data as { executionId?: string; peer?: PeerStart; from?: unknown };
    if (event.type === "execution.started" && data.peer?.message === question) executions.add(data.executionId!);
    const isOurs = data.executionId !== undefined && executions.has(data.executionId);
    if (event.type === "execution.started" && isOurs) working = true;
    if (event.type === "execution.ended" && isOurs) {
      working = false;
      ended = data as EventData["execution.ended"];
    }
    if (event.type === "msg.user" && working && data.from === undefined) ownerJoined = true;
    if (event.type !== "msg.assistant" || !isOurs) continue;
    last = data as EventData["msg.assistant"];
    const { input, output, cacheRead, cacheWrite } = last.usage;
    steps += 1;
    tokens += input + output + cacheRead + cacheWrite;
  }
  const who = `chat "${chat.title}" (${chat.id})`;
  if (ownerJoined) return `The owner of ${who} joined this conversation, so the answer stays in that chat.`;
  const shownTokens = tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
  const shownSteps = steps === 1 ? "1 step" : `${steps} steps`;
  const status = `Answer from ${who}: ${outcomeOf(ended)}, ${shownSteps}, ${shownTokens} tokens`;
  const text = (last?.content ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
  return `${status}\n\n${text === "" ? `(${who} finished without text)` : text}`;
}
