// The seam between chats. A tool gets it bound to its own execution, so it can
// list the chats it may reach, leave a message in one, and read the messages
// left for its own thread. It writes nothing but peer.pending into another
// thread: no owner message, no permission event, no change to its tools.
// With the children package wired in, it also starts the chats a model
// starts under its own and reads them (src/children/).
import type { Database } from "bun:sqlite";
import { agentName } from "../agents/names.ts";
import { providerOf } from "../llm/providers.ts";
import type { Limits } from "../permissions/limits.ts";
import { eventsOfTypes, threadEvents } from "../store/events.ts";
import { startedAbove } from "../store/lineage.ts";
import type { AppendInput, ChatInfo, EventData, PeerPair, PeerPending, PeerSend, PeerSender, PeerStart, StoredEvent, ThreadsSeam } from "../types.ts";
import { answerText, waitingMessages } from "./release.ts";

const TITLE_LENGTH = 80;
const ROOT_TITLE_LENGTH = 40;

// The fields of peer events that hold another chat's words, for redaction.
export const peerRedactFields: Record<string, string[]> = { "peer.pending": ["text", "sender.title"] };

// The sending execution: its thread, and where its chain of messages began.
// An execution the owner started is its own origin, with no hops.
// originWorkspace is the folder pinned in the message this execution works for.
export type PeerChain = { thread: string; origin: string; originThread: string; hops: number; originWorkspace?: string };

export type PeerSeamDeps = {
  db: Database;
  append: (...inputs: AppendInput[]) => void;
  // Called once a message is stored, so the target can take it if it's free.
  pending: (target: string) => void;
  // The owner's peer limits, read on every send so a change applies at once.
  // Passed in because the browser bundle imports this file, and can't read one.
  limits: () => Limits["peers"];
  // The children package's methods (createChildren), made by the reply loop
  // and passed in, since the page imports this file through store/redact.ts
  // and can't bundle them. Absent, as in the branch routes' seam, a chat
  // can't start chats from here.
  children?: Pick<ThreadsSeam, "startChat" | "waitForChat" | "readChat">;
};

// workspace is where the chat works now; moved, whether it ever changed folder.
// notAChat: a /btw thread (branches.md) or an imported record (import.md,
// decision 3). Neither is a chat to other chats: it takes no messages, and
// no chat learns it exists.
// root: the chat a branch was made from. agent: the agent program a chat runs
// on, which can't read messages from other chats (docs/spec/acp.md, decision 8).
type Chat = ChatInfo & { provider: string; takesMessages: boolean; muted: boolean; createdIn: string; moved: boolean; notAChat: boolean; root: string | undefined; agent: string | undefined };

// Titles are the owner's or a sender's words, shown beside ids: one plain
// line, so a title can't pose as desk's text or a quote's end.
export function cleanTitle(title: string): string {
  const plain = title.replace(/[\u0000-\u001f\u007f"'`‘’“”]/g, " ").replace(/ +/g, " ");
  return plain.trim().slice(0, TITLE_LENGTH);
}

const isNotAChat = (data: EventData["thread.created"]) => data.kind === "btw" || data.kind === "imported";

export function createPeerSeam(deps: PeerSeamDeps) {
  // A thread that doesn't exist is undefined. One created before chats could
  // talk has no read_message pinned, so it can't take messages.
  function chat(id: string): Chat | undefined {
    const events = eventsOfTypes(deps.db, ["thread.created", "thread.renamed", "peers.muted", "thread.workspace_changed"], id);
    const created = events.find((event) => event.type === "thread.created");
    if (!created) return undefined;
    const data = created.data as EventData["thread.created"];
    const createdIn = data.workspace ?? "";
    let title = data.title;
    let muted = false;
    let workspace = createdIn;
    for (const event of events) {
      if (event.type === "thread.renamed") title = (event.data as EventData["thread.renamed"]).title;
      if (event.type === "peers.muted") muted = (event.data as EventData["peers.muted"]).on;
      if (event.type === "thread.workspace_changed") workspace = (event.data as EventData["thread.workspace_changed"]).workspace;
    }
    const takesMessages = (data.tools ?? []).some((tool) => tool.name === "read_message");
    const moved = events.some((event) => event.type === "thread.workspace_changed");
    const notAChat = isNotAChat(data);
    const root = data.branch && data.branch.chat !== id ? data.branch.chat : undefined;
    const agent = agentName(data.provider);
    return { id, title: cleanTitle(title), workspace, provider: providerOf(data), takesMessages, muted, createdIn, moved, notAChat, root, agent };
  }

  // v0.1 has no workspace trust.
  function senderOf(thread: string): PeerSender {
    const sender = chat(thread)!;
    return { title: sender.title, workspace: sender.workspace, provider: sender.provider, trusted: false };
  }

  function refusal(chain: PeerChain, target: Chat | undefined, id: string, limits: Limits["peers"]): string | undefined {
    if (!target || target.notAChat) return `There is no chat ${id}.`;
    if (target.agent) return `That chat runs on ${target.agent}, which can't read messages from other chats.`;
    if (target.id === chain.thread) return "A chat can't send a message to itself.";
    if (!target.takesMessages) return `Chat ${id} was made before chats could talk to each other, so it can't take messages.`;
    if (target.muted) return `Chat "${target.title}" (${id}) isn't taking messages.`;
    const waiting = waitingMessages(eventsOfTypes(deps.db, ["peer.pending", "peer.withdrawn", "msg.user"], id));
    if (waiting.length >= limits.maxWaiting) return `Chat "${target.title}" (${id}) already has ${limits.maxWaiting} messages waiting. Try later.`;
    return undefined;
  }

  // Hops bound ask chains, relays and ping-pong alike; nothing waits on
  // anything, so a cycle can't deadlock. Answers count toward neither limit.
  function limitReached(chain: PeerChain, limits: Limits["peers"]): string | undefined {
    if (chain.hops >= limits.maxHops) return `This would be message ${chain.hops + 1} in a chain of chats; at most ${limits.maxHops} are allowed.`;
    const all = eventsOfTypes(deps.db, ["peer.pending"]).map((event) => event.data as PeerPending);
    const sent = all.filter((data) => data.origin === chain.origin && data.kind !== "answer");
    if (sent.length >= limits.maxPerOrigin) return `This task has already sent ${limits.maxPerOrigin} messages to other chats, the most it may.`;
    return undefined;
  }

  // Where a chain began, pinned when its first message is sent: the origin
  // chat may be moved later, and a relay must not then look as if it began
  // in the new folder. A message from before chains pinned it began where
  // its origin was created, since no chat could move then.
  // A chat a model started does its own work for the chats above it, so that
  // work began where the top-most of them works.
  function originFolder(chain: PeerChain): string {
    if (chain.originThread !== chain.thread) return chain.originWorkspace ?? chat(chain.originThread)?.createdIn ?? "";
    const top = startedAbove(deps.db, chain.thread).at(-1) ?? chain.thread;
    return chat(top)!.workspace;
  }

  // The boundary in v0.1 is the workspace. A message from `from`, the folder
  // its sender counts as being in, reaches a chat in the same folder freely;
  // across folders, only where the owner paired the sender with the target.
  // A pair holds for the two folders its card showed, not wherever either
  // chat goes next. One from before pairs named folders holds while neither
  // chat has moved.
  function mayReach(sender: string, from: string, target: Chat): boolean {
    if (from === target.workspace) return true;
    const marks = eventsOfTypes(deps.db, ["peer.paired", "peer.unpaired"], sender);
    const last = marks.findLast((event) => (event.data as EventData["peer.paired"]).target === target.id);
    if (last?.type !== "peer.paired") return false;
    const { workspaces } = last.data as EventData["peer.paired"];
    if (!workspaces) return !chat(sender)!.moved && !target.moved;
    return workspaces.sender === from && workspaces.target === target.workspace;
  }

  // The pairs the owner must allow: the sender to the target and, for a
  // message sent while working for another chat, where the chain began too.
  // A chat a model started relays its own work for each chat above it, so
  // each of them is a leg as well: a child in a subfolder, which needs no
  // card, never carries its parent across a boundary the parent can't cross.
  // Each carries the two folders the card will show.
  function pairsToApprove(chain: PeerChain, target: Chat): PeerPair[] {
    const legs = [{ sender: chain.thread, from: chat(chain.thread)!.workspace }];
    const isOwnWork = chain.originThread === chain.thread;
    const isRelay = !isOwnWork && chain.originThread !== target.id;
    if (isRelay) legs.push({ sender: chain.originThread, from: originFolder(chain) });
    const above = isOwnWork ? startedAbove(deps.db, chain.thread) : [];
    for (const sender of above.filter((id) => id !== target.id)) legs.push({ sender, from: chat(sender)!.workspace });
    const unpaired = legs.filter((leg) => !mayReach(leg.sender, leg.from, target));
    return unpaired.map((leg) => ({ sender: leg.sender, target: target.id, workspaces: { sender: leg.from, target: target.workspace } }));
  }

  function forExecution(chain: PeerChain): ThreadsSeam {
    return {
      // all: every chat, which the owner allowed, since titles summarise private work.
      listChats(all = false) {
        // Side questions, records and agent chats never show, even when the
        // owner allowed every chat. Side questions and records are left out
        // before each is read, since one import can bring thousands of records.
        const created = eventsOfTypes(deps.db, ["thread.created"]).filter((event) => !isNotAChat(event.data as EventData["thread.created"]));
        const chats = created.map((event) => chat(event.thread)!).filter((target) => target.agent === undefined);
        const here = chat(chain.thread)!.workspace;
        const limits = deps.limits();
        const reachable = (target: Chat) => refusal(chain, target, target.id, limits) === undefined && mayReach(chain.thread, here, target);
        const shown = chats.filter((target) => target.id !== chain.thread && (all || reachable(target)));
        // A branch is a chat of its own, so list_chats says whose branch it is.
        // The root's title is a chat's title like any other: it shows only where
        // the root itself shows, and is cut apart from the branch's own name.
        const shownIds = new Set([chain.thread, ...shown.map((target) => target.id)]);
        function label(target: Chat): string {
          const root = chats.find((candidate) => candidate.id === target.root);
          if (!root || !shownIds.has(root.id)) return target.title;
          const rootPart = root.title.length > ROOT_TITLE_LENGTH ? `${root.title.slice(0, ROOT_TITLE_LENGTH).trimEnd()}…` : root.title;
          return `${rootPart} › ${target.title}`;
        }
        // The chats this one's model started, which read_chat reads.
        const startedSql = "SELECT id FROM threads WHERE parent = ? AND parent_by = 'model'";
        const started = new Set(deps.db.query<{ id: string }, [string]>(startedSql).all(chain.thread).map((row) => row.id));
        const marked = (target: Chat) => (started.has(target.id) ? `${label(target)} (started by this chat)` : label(target));
        return shown.map((target) => ({ id: target.id, title: marked(target), workspace: target.workspace }));
      },
      // Nothing to approve for a side question or a record either: no card for a message that can't go.
      pairsToApprove(id: string) {
        const target = chat(id);
        const isChat = target !== undefined && !target.notAChat && target.agent === undefined;
        return isChat ? pairsToApprove(chain, target) : [];
      },
      deliverPeer(send: PeerSend) {
        const target = chat(send.target);
        const limits = deps.limits();
        const refused = refusal(chain, target, send.target, limits) ?? limitReached(chain, limits);
        if (refused) return refused;
        const needsOwner = !send.approved && pairsToApprove(chain, target!).length > 0;
        if (needsOwner) return `Chat "${target!.title}" (${send.target}) is in another workspace, and the owner hasn't allowed this.`;
        // The owner allowed a message into the folder the card showed. An
        // idle target can be moved while the card is open.
        const movedSince = send.approvedFolder !== undefined && send.approvedFolder !== target!.workspace;
        if (movedSince) return `Chat "${target!.title}" (${send.target}) moved to another folder while the owner was asked; ask again.`;
        const message = crypto.randomUUID();
        const { origin, originThread } = chain;
        const from = { thread: chain.thread, call: send.call };
        const data: PeerPending = { message, kind: send.kind, from, sender: senderOf(chain.thread), text: send.text, origin, originThread, hops: chain.hops + 1, originWorkspace: originFolder(chain) };
        deps.append({ thread: send.target, type: "peer.pending", data });
        deps.pending(send.target);
        return { message, chat: { id: target!.id, title: target!.title, workspace: target!.workspace } };
      },
      readMessage(message: string) {
        const pending = eventsOfTypes(deps.db, ["peer.pending"], chain.thread).map((event) => event.data as PeerPending);
        return pending.find((data) => data.message === message);
      },
      ...deps.children,
    };
  }

  // Answers a question once its target has gone idle, in one write with the
  // mark that it's answered. The answer keeps the question's origin and hops.
  // A question its asker withdrew goes unanswered.
  function answer(thread: string, question: PeerStart, events: StoredEvent[]) {
    const isClosed = events.some((event) => {
      const isMark = event.type === "peer.answered" || event.type === "peer.withdrawn";
      return isMark && (event.data as { message: string }).message === question.message;
    });
    if (isClosed) return;
    const sender = senderOf(thread);
    const text = answerText(events, question.message, { id: thread, title: sender.title });
    const { origin, originThread, hops } = question;
    const data: PeerPending = { message: crypto.randomUUID(), kind: "answer", from: { thread }, inReplyTo: question.message, sender, text, origin, originThread, hops };
    if (question.originWorkspace) data.originWorkspace = question.originWorkspace;
    const answered: AppendInput = { thread, type: "peer.answered", data: { message: question.message } };
    deps.append(answered, { thread: question.sender, type: "peer.pending", data });
    deps.pending(question.sender);
  }

  // Answers each question taken in but neither answered nor withdrawn: a desk
  // that died between ending an execution and writing its answer leaves one.
  // Those in `working` an execution still works for, so they wait for it.
  function answerUnanswered(working: Set<string | undefined>) {
    const events = eventsOfTypes(deps.db, ["execution.started", "peer.answered", "peer.withdrawn"]);
    const marks = events.filter((event) => event.type !== "execution.started");
    const closed = new Set(marks.map((event) => (event.data as { message: string }).message));
    const questions = new Map<string, { thread: string; question: PeerStart }>();
    for (const event of events) {
      const { peer } = event.data as EventData["execution.started"];
      const isOpenQuestion = event.type === "execution.started" && peer?.kind === "ask" && !closed.has(peer.message);
      if (isOpenQuestion && !working.has(peer.message)) questions.set(peer.message, { thread: event.thread, question: peer });
    }
    for (const { thread, question } of questions.values()) answer(thread, question, threadEvents(deps.db, thread));
  }

  // The origin of the thread's latest work, if that chain began here: an
  // execution the owner started, or one working for an answer to it.
  function originBegunIn(thread: string): string | undefined {
    const latest = eventsOfTypes(deps.db, ["execution.started"], thread).at(-1);
    if (!latest) return undefined;
    const { executionId, peer } = latest.data as EventData["execution.started"];
    if (!peer) return executionId;
    return peer.originThread === thread ? peer.origin : undefined;
  }

  // Withdraws a chain's messages still waiting, and those whose executions
  // are being stopped. True when there was any.
  function withdraw(origin: string, working: { thread: string; message: string }[]): boolean {
    const reason = "the chat where this began was stopped";
    const writes: AppendInput[] = working.map(({ thread, message }) => ({ thread, type: "peer.withdrawn", data: { message, reason } }));
    const targets = new Set(eventsOfTypes(deps.db, ["peer.pending"]).map((event) => event.thread));
    for (const target of targets) {
      const waiting = waitingMessages(eventsOfTypes(deps.db, ["peer.pending", "peer.withdrawn", "msg.user"], target));
      for (const data of waiting.filter((data) => data.origin === origin)) {
        writes.push({ thread: target, type: "peer.withdrawn", data: { message: data.message, reason } });
      }
    }
    if (writes.length > 0) deps.append(...writes);
    return writes.length > 0;
  }

  const titleOf = (thread: string) => chat(thread)?.title ?? thread;

  return { forExecution, answer, answerUnanswered, originBegunIn, withdraw, titleOf };
}
