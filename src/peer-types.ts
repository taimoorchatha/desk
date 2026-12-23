// Chats talking to chats, and the thread summary the lists show. Re-exported by src/types.ts.
import type { ChildOf, Effort, StoredEvent } from "./event-types.ts";
import type { ToolCtx, ToolResult } from "./tool-types.ts";

// ---------- Chats talking to chats ----------

export type PeerKind = "send" | "ask" | "answer";
// provider and trusted join the boundary when desk has more than one of each.
export type PeerSender = { title: string; workspace: string; provider: string; trusted: boolean };
// origin is the execution where the chain began, in originThread; hops counts
// the messages since. An answer keeps its question's origin and hops.
// originWorkspace is the folder the chain's first sender worked in when it
// sent, pinned so a later move of that chat changes nothing; a relay copies
// it. Absent (older events), it is the origin thread's thread.created folder.
export type PeerPending = {
  message: string;
  kind: PeerKind;
  from: { thread: string; call?: string };
  inReplyTo?: string;
  sender: PeerSender;
  text: string;
  origin: string;
  originThread: string;
  hops: number;
  originWorkspace?: string;
};
// An execution that another chat's message started. One that goes on from it
// (for a queued owner message, or after a restart) works for the same message.
export type PeerStart = { message: string; kind: PeerKind; sender: string; origin: string; originThread: string; hops: number; originWorkspace?: string };
export type PairFolders = { sender: string; target: string };
// The sender may message the target without asking: same workspace or paired.
// workspaces: both chats' folders as the pair card shows them.
export type PeerPair = { sender: string; target: string; workspaces?: PairFolders };
// What a tool asks the owner itself, beyond the rules; tool "peer" is a
// message across workspaces, which "always" pairs rather than adding a rule.
export type OwnerAsk = { tool: string; reason: string; summary: string; once?: boolean; pairs?: PeerPair[] };
export type ChatInfo = { id: string; title: string; workspace: string };
// approved: the owner allowed this message across workspaces, on a card that
// showed the target in approvedFolder.
export type PeerSend = { target: string; kind: "send" | "ask"; text: string; call: string; approved?: boolean; approvedFolder?: string };

// The one door from a tool to other chats (src/peers/seam.ts), bound to the
// calling thread: it reads only that thread's messages and writes nothing but
// peer.pending into another thread.
export type ThreadsSeam = {
  listChats(all?: boolean): ChatInfo[];
  pairsToApprove(target: string): PeerPair[];
  deliverPeer(send: PeerSend): string | { message: string; chat: ChatInfo };
  readMessage(message: string): PeerPending | undefined;
  // Chats under this one (docs/spec/child-chats.md). Absent where the children
  // package isn't wired in. Each returns the tool's output, refusals included.
  startChat?(start: StartChatInput, ctx: ToolCtx): Promise<ToolResult>;
  waitForChat?(chat: string, signal: AbortSignal): Promise<void>;
  readChat?(read: { chat: string; wait?: boolean }, ctx: ToolCtx): Promise<ToolResult>;
};

// start_chat's input. Without `chat`, a new chat; with it, a follow-up task
// for an idle chat this chat started.
export type StartChatInput = {
  task: string;
  title?: string;
  folder?: string;
  model?: string;
  provider?: string;
  effort?: Effort;
  wait?: boolean;
  carry?: boolean;
  budgetTokens?: number;
  chat?: string;
  profile?: string; // an agent profile from .claude/agents (src/profiles/)
};

// File claims among chats sharing a workspace (src/peers/claims.ts), bound to
// the calling chat. check is why another chat holds a path; held lists every
// live claim in the workspace, by chat.
export type ToolClaims = { check(path: string): string | undefined; claim(path: string): void; held(): Map<string, string[]> };

export type ThreadSummary = {
  id: string;
  title: string;
  model: string;
  updatedAt: string; // HLC of the newest event
  running: boolean;
  workspace?: string; // the folder it works in now; absent for a thread from before M2
  archived?: boolean; // absent means not archived
  pinOrder?: number; // its place in the Pinned section, lowest first; absent means not pinned
  // On a branch only (docs/spec/branches.md): its chat's root thread, the
  // thread it forked and the item it forked after. A root is its own chat.
  chat?: string;
  branchFrom?: string;
  branchAfter?: string | null;
  // On a child chat only: its parent thread, who started it and how deep it is.
  parent?: string;
  childBy?: ChildOf["by"];
  depth?: number;
  kind?: "chat" | "btw" | "imported"; // absent means "chat"
  // On an imported record only (docs/spec/import.md): its source and id there,
  // whether an import finished it, whether its batch is undone, and the
  // source's id of the chat it sits under.
  imported?: { source: string; id: string; done: boolean; hidden: boolean; parent?: string };
  // On a chat that continues an imported record in place (#127): the record it stands in for.
  inPlaceOf?: string;
};
