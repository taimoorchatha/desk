// Shared contracts for M1. Every module imports these; change them only by
// agreement, because parallel work depends on them staying put.
import type Anthropic from "@anthropic-ai/sdk";
import type { Database } from "bun:sqlite";
import type { ContextEventData, ContinuesChat } from "./context-types.ts";
import type { ModelFacts, ReplyContent } from "./model-types.ts";

// ---------- Events (the log) ----------

export type DeskEvent = {
  id: string; // UUIDv7, unique on every machine
  origin: string; // node id that wrote it
  originSeq: number; // 1, 2, 3… per node, no gaps
  thread: string;
  parent?: string; // previous conversation event on this branch
  type: string; // namespaced: "msg.user", "execution.ended", ...
  v: number; // version of this type's data shape
  at: string; // hybrid logical clock, sortable string
  epoch: number; // hand-off generation of the thread (always 0 in M1)
  data: unknown;
};

// A stored event plus this node's local arrival number, used as the cursor.
export type StoredEvent = DeskEvent & { cursor: number };

export type AppendInput = {
  thread: string;
  type: string;
  data: unknown;
  parent?: string;
  v?: number; // defaults to 1
};

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

// One instruction file a new chat found (docs/spec/memory.md, decision 4).
// path: real path; hash: sha256 of what was read; bytes: as loaded, after a
// cut; reason: why it was skipped.
export type InstructionRef = {
  path: string;
  source: "owner" | "folder";
  hash: string;
  bytes: number;
  state: "loaded" | "cut" | "not approved" | "skipped";
  reason?: string;
};

// Data shapes of the M1 event types, keyed by type. Long chats' events are in
// src/context-types.ts.
export type EventData = ContextEventData & {
  // workspace and tools are new in M2; threads created in M1 have neither (no tools).
  // tools holds the full definitions as sent to the model: a later desk version that
  // rewords a tool must not change an existing thread's history.
  // branch: present on a branch (docs/spec/branches.md), whose model, effort,
  // system and tools are its root's, unchanged, so its requests start with
  // the same bytes; its workspace is its parent's folder at the fork point.
  // kind: absent means "chat"; a "btw" is a side question's thread.
  "thread.created": {
    title: string;
    model: string;
    effort: Effort;
    system: string;
    workspace?: string;
    tools?: Anthropic.Tool[];
    branch?: BranchPoint;
    // parent: present on a chat started under another (docs/spec/child-chats.md).
    parent?: ChildOf;
    kind?: "chat" | "btw" | "imported";
    // An imported chat (docs/spec/import.md, decision 3): a record of another
    // tool's chat, never sent to a model. cwd is text; desk never opens it.
    imported?: { source: string; id: string; batch: string; createdAt?: string; updatedAt?: string; cwd?: string; format: 1 };
    // A new chat that carries an imported record as text (import.md, decision
    // 4). through: the last import.message it carries; summary: a summary chat;
    // from: the first it carries, when older ones were left out.
    continues?: { record: string; through: string; how: "whole" | "recent" | "summary" | "summarize"; summary?: string; from?: string };
    continuesChat?: ContinuesChat; // continued from another chat with a summary (compaction.md, decision 11)
    // The endpoint the chat is pinned to (docs/spec/providers.md, decision 3).
    // Absent means "anthropic", so every older chat stays as it was.
    provider?: string;
    // What the chat's system prompt pinned from the project instructions and
    // saved memories (docs/spec/memory.md, decisions 4 and 6). Absent on older
    // chats. instructions: [] or memory.off: the owner started it without them.
    instructions?: InstructionRef[];
    memory?: { ids: string[]; unreviewed: number; askAlways?: true } | { off: true };
    // The connector tools pinned with this chat (docs/spec/connectors.md,
    // decision 4). The request builder never reads it; `tools` is what's sent.
    connectors?: PinnedConnector[];
  };
  // The owner turned a connector off or on in this chat (connectors.md, decision 6).
  "connector.toggled": { id: string; on: boolean };
  // auto: desk took the title from the owner's first message, so redacting that message blanks it.
  "thread.renamed": { title: string; auto?: true };
  // The owner moved the thread out of the list, or back. Only while it is idle.
  "thread.archived": { archived: boolean };
  // An imported record's items, in order (docs/spec/import.md, decision 3).
  // The request builder reads none of them. role "call": text is its input as
  // JSON text; "result": its output. cut: characters left out past the cap;
  // redacted: secrets replaced. files: sha256 once the file is copied.
  "import.message": {
    i: number;
    role: "user" | "assistant" | "system" | "call" | "result";
    text: string;
    at?: string;
    id?: string;
    model?: string;
    thinking?: string;
    name?: string;
    call?: string;
    status?: "completed" | "error";
    files?: { name: string; mime: string; bytes: number; sha256?: string }[];
    cut?: number;
    redacted?: number;
  };
  // Last in an import: a record without it is unfinished and not listed.
  // hash: SHA-256 over each item's role and text, to tell same, grown and changed apart.
  "import.complete": { messages: number; hash: string; skipped?: Record<string, number> };
  // Undo (hidden) or restore an import batch; nothing is deleted.
  "import.hidden": { batch: string; hidden: boolean };
  // The thread works in another folder from here on (docs/spec/workspace-change.md).
  // by "model": the owner approved the model's change_workspace call (callId).
  // Both are real paths. The request builder never reads it.
  "thread.workspace_changed": { workspace: string; previous: string; by: "owner" | "model"; callId?: string };
  // delivery is new in M2: "steer" joins the running reply at its next step,
  // "queue" waits for it to finish. Absent means "steer". `from` marks desk's
  // fixed line for a message released from another chat: never the owner's.
  // `quote`: on a /btw's first question only; see BtwQuote.
  // `parent` marks the task a parent chat gave this child chat; `child`, desk's
  // line waking a parent when a chat it started finished (src/children/triage.ts).
  // Their `peer?: undefined` keeps `from?.peer` readable on every shape.
  "msg.user": { text: string; clientId: string; delivery?: Delivery; from?: { peer: string } | { parent: { thread: string; call: string }; peer?: undefined } | { child: string; peer?: undefined }; quote?: BtwQuote };
  // Chats talking to chats (docs/spec/chats.md). A message waits in its target
  // as peer.pending, which the conversation order ignores, until reply.ts
  // releases it; its text reaches the model only through read_message.
  "peer.pending": PeerPending;
  "peer.answered": { message: string };
  "peer.withdrawn": { message: string; reason: string };
  // On the sender: the owner's "always for this pair", one direction only.
  // workspaces: the two folders the pair card showed; the pair counts only there.
  "peer.paired": { target: string; workspaces?: PairFolders };
  "peer.unpaired": { target: string };
  // Written only by the owner's route.
  "peers.muted": { on: boolean };
  // On the claiming chat: its write claims a file (relative to the workspace)
  // until its execution ends plus 10 minutes, or file.released.
  "file.claimed": { path: string; thread: string; workspace: string };
  "file.released": { path: string; thread: string; workspace: string };
  // Stored before a tool runs, so a crash mid-call is visible on restart.
  "tool.started": { executionId: string; callId: string; name: string; input: unknown; title: string; kind: ToolKind };
  // M3: an operator note appended to the conversation (sent as user text after
  // the next user message), e.g. "files were rewound to before step 4".
  // shown: the owner sees it in the chat too; the request never reads it.
  // carried: the note is chat `thread`'s conversation through event `through`,
  // copied into a chat started under it (src/children/carry.ts), so redacting
  // an event of that chat blanks the note too.
  "msg.system": { text: string; shown?: true; carried?: { thread: string; through: string } };
  // M3: a tool call is waiting for the owner. Answered by exactly one perm.answered.
  // summary is the command line or path; an "always" answer allows each of `asks`.
  // peer names the other chat whose message caused the call; once forbids "always".
  "perm.asked": {
    executionId: string;
    callId: string;
    askId: string;
    tool: string;
    reason: string;
    summary: string;
    asks: string[];
    peer?: { sender: string; title: string; workspace: string; trusted: boolean };
    once?: boolean;
    // A message across workspaces: the chats an "always" answer pairs.
    pairs?: PeerPair[];
  };
  "perm.answered": { askId: string; decision: PermissionDecision };
  // The chat's permission mode from here on (docs/spec/yolo.md). Written only by
  // the owner's route, or by desk turning YOLO off: the chat was closed past the
  // grace period, the spending cap was reached, the disk ran low, or the chat
  // moved folders. Never by a tool. The request builder never reads it.
  "perm.mode_changed": {
    mode: PermMode;
    by: "owner" | "closed" | "cap" | "disk" | "moved";
    pinned?: true; // stays on when the chat is closed; off only when turned off
    capTokens?: number; // set when YOLO turns on from default: the cap for this session
    minutes?: number; // by "closed": how long the chat was closed before YOLO went off
  };
  // M3: "allow always" adds a rule to the thread; rules apply in order, last match wins.
  "perm.rule": { rule: PermissionRule };
  // M3: a snapshot of the workspace taken before a step's tools ran. workspace
  // is the folder it is of; absent (older events), thread.created's. skipped:
  // files desk couldn't read, which the snapshot left out (audit A1-12), the
  // first few by name; skippedCount is how many in all, set when that is more.
  "checkpoint.created": { executionId: string; step: number; commit: string; workspace?: string; skipped?: string[]; skippedCount?: number };
  // A step that may change files ran with no snapshot before it, so a rewind
  // can't undo it. reason is git's or the system's own words, shown as text.
  "checkpoint.failed": { executionId: string; step: number; workspace: string; reason: string };
  // commitBefore records the files just before the rewind, so it can be undone.
  // forBranch: the branch this rewind was for (docs/spec/branches.md).
  // files: only those now as the checkpoint had them. leftInPlace: files the
  // rewind couldn't restore (audit A1-9, A1-10); set when it stopped part-way.
  "checkpoint.restored": { checkpointEventId: string; files: string[]; commitBefore: string; workspace?: string; forBranch?: string; leftInPlace?: string[] };
  // M3: blanks another event's data everywhere it is shown or sent (secrets leak).
  "event.redacted": { target: string; reason: string };
  // Exactly one per tool.started. `output` is what the model sees, already capped.
  "tool.ended": {
    executionId: string;
    callId: string;
    status: "completed" | "error" | "aborted";
    output: string;
    ms: number;
    display?: ToolDisplay; // UI-only extras; never sent to the model
    images?: ToolImage[]; // sent to the model after `output`, exactly as stored
  };
  // peer: the message from another chat this execution works for.
  "execution.started": { executionId: string; peer?: PeerStart };
  // Release Y: the thread's effort or model from its next reply on. Appended only
  // while it is idle; the system prompt and tools stay as pinned at thread.created.
  "thread.effort_changed": { effort: Effort };
  "thread.model_changed": { model: string };
  // A chat on an endpoint: what its server's list said of the model, read
  // before the chat's first request to that model and kept, so a later change
  // to the list never changes the chat's requests (invariant 3).
  "thread.model_facts": { model: string } & ModelFacts;
  // A chat on an agent program (docs/spec/acp.md): the session the agent keeps its history in. Written
  // when the agent makes one; the newest is the one desk reloads. cwd is the folder it was made in.
  "agent.session": { agent: string; sessionId: string; cwd: string };
  "msg.assistant": {
    executionId: string;
    // The endpoint that produced it (absent = "anthropic"). A chat is pinned to one
    // provider, so a reply goes back only to the provider that made it.
    provider?: string;
    model: string;
    content: ReplyContent; // exactly as the API returned it
    stopReason: string | null;
    usage: Usage;
    // What the server changed in the request before using it, when it lists any,
    // so a cache problem shows after the fact (docs/spec/providers.md, decision 9).
    inputTransformations?: unknown[];
  };
  // Written by a desk that drained this execution at a restart it planned,
  // so the next desk can tell that from a crash.
  "execution.drained": { executionId: string };
  "execution.ended": {
    executionId: string;
    outcome: "done" | "stopped" | "failed" | "cut";
    error?: string;
    // A cut that a planned restart drained cleanly: nothing was lost.
    drained?: true;
  };
};

export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

// Where a branch forked. Ids, not cursors, so it means the same on every
// machine. A branch reads `from`'s view up to and including `through`, and of
// its conversation keeps the items up to `after` (none when null): "Edit"
// keeps what was stored before the edited message but not the message.
export type BranchPoint = {
  chat: string; // the chat's root thread
  from: string; // the thread whose view this branch forked
  after: string | null;
  through: string;
  how: "after" | "edit" | "btw" | "subtask" | "promote";
  clientId?: string; // the creating request's, so a retried POST finds it
};

// A /btw asked about part of one message: that message's event id, the words
// the owner selected and where they start in its text as shown. It rides on
// the question, not thread.created, so redacting the question removes it too.
export type BtwQuote = { event: string; text: string; offset?: number };

// A server's tools as a chat pinned them. readOnly is the server's word, shown,
// never obeyed; headers maps a parameter's JSON pointer to its x-mcp-header name.
export type PinnedConnector = { id: string; name: string; tools: { name: string; mcpName: string; readOnly: boolean; headers?: Record<string, string> }[] };

// Present on a chat that was started under another (docs/spec/child-chats.md).
// The parent is any thread that can reply: a chat, a branch or another child.
// Never changed later. "workflow" is Ultracode's agents, hidden in the list.
export type ChildOf = {
  thread: string;
  by: "owner" | "model" | "workflow";
  call?: string; // the parent's start_chat or run_workflow call
  execution?: string; // that call's execution
  depth: number; // 1 under a top-level chat
  budget?: number; // tokens; set when a model started it
};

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
};

// ---------- Tools (M2) ----------

export type Delivery = "steer" | "queue";

// ACP's tool kinds, so a later ACP adapter stays thin.
export type ToolKind = "read" | "edit" | "search" | "execute" | "other";

export type ToolDisplay =
  // line: where before and after start in the file. Without it (older events)
  // they hold the whole file.
  | { type: "diff"; path: string; before: string; after: string; line?: number }
  // sandboxed and network (M3) say how the command ran; older events lack them.
  // stdout and stderr only in older events: the result's output holds both.
  | { type: "command"; command: string; exitCode: number | null; stdout?: string; stderr?: string; sandboxed?: boolean; network?: boolean }
  | { type: "files"; paths: string[] };

// The hash of the file's raw bytes, and for small files the text, so a stale
// refusal can show what changed. The text may be dropped to bound memory.
// `shown` is a newer version a refusal showed, seen from the model's next turn.
export type Seen = { hash: string; text?: string; shown?: { hash: string; text: string } };

export type ToolCtx = {
  workspace: string; // absolute, real path; file tools stay inside it
  thread: string;
  signal: AbortSignal; // aborted on Stop; tools should finish quickly when it fires
  // Each file as the model last read or wrote it, per thread.
  // edit/write refuse a file that changed since, so the model never edits blind.
  seen: Map<string, Seen>;
  threads?: ThreadsSeam; // absent where chats can't message each other
  call?: string; // the id of the call being run
  peer?: PeerStart; // set when another chat's message started this execution
  ask?: (request: OwnerAsk) => Promise<boolean>; // asks the owner; true when allowed
  claims?: ToolClaims;
  readEnvFiles?: boolean; // the owner's switch for this workspace's .env files; unset hides them
  // Moves the chat to `folder`, a real path the owner just allowed on this
  // call's card. Returns why it was refused, or nothing once the chat moved.
  moveWorkspace?: (folder: string, callId?: string) => string | undefined;
  // desk's event log, for a tool that keeps a package's own system thread, as
  // memory's tools keep `memory` (docs/spec/memory.md, decision 6). Absent
  // where no reply loop runs the call. publish sends an event the tool just
  // appended to the open tabs, as the loop does for its own.
  log?: { db: Database; node: string; clock: { tick(): string }; publish: (event: StoredEvent) => void };
};

// An image a tool returns, such as a screenshot (docs/spec/browser.md, CP-B1).
// data is base64. It is stored in tool.ended exactly as it is sent, so the
// same events always give the same request bytes.
export type ToolImage = { mediaType: "image/jpeg"; data: string; width: number; height: number };

export type ToolResult = { output: string; isError?: boolean; display?: ToolDisplay; images?: ToolImage[] };

export type ToolDef<Input = any> = {
  name: string; // snake_case, stable: it is part of every thread's pinned tool list
  description: string; // says when to use it, not just what it does
  inputSchema: Record<string, unknown>; // JSON Schema sent to the model
  parse(input: unknown): Input; // validates model output; throws a readable Error
  kind: ToolKind;
  parallel: boolean; // true only for tools that change nothing
  // false for a tool that keeps its order (parallel: false) but can't change
  // files, so no checkpoint is taken before its step
  checkpoint?: false;
  title(input: Input): string; // one line for the timeline, e.g. "read src/main.ts"
  run(input: Input, ctx: ToolCtx): Promise<ToolResult>;
  // The output for a call a desk restart cut, in place of the generic line.
  // Pure: ids it names are derived from the call (docs/spec/child-chats.md).
  onRestart?(started: EventData["tool.started"], thread: string): string;
};

// ---------- Permissions and sandbox (M3) ----------

export type PermissionEffect = "allow" | "ask" | "deny";
// "cancelled" is written by Stop or a restart while the ask was still open.
export type PermissionDecision = "allow_once" | "allow_always" | "deny" | "cancelled";

// `match` is a glob on the call's resource: a workspace-relative path for file
// tools, the command line for run_command, "network" for network access.
export type PermissionRule = { tool: string; match?: string; effect: PermissionEffect };

// "default" asks as usual; YOLO stops asking before work inside the chat's folder.
export type PermMode = "default" | "yolo" | "yolo_network";
// A chat's mode and its YOLO session: the session's cap and the tokens spent
// in it. After YOLO turns off, cap and spent stay those of the last session.
export type PermState = { mode: PermMode; pinned: boolean; cap: number; spent: number };

// All paths are real paths (symlinks resolved). Your home folder is unreadable
// by default: commands see the workspace, the toolchain folders in `readable`,
// and the system outside home. A denied path is denied by its given and real path.
export type SandboxPolicy = {
  workspace: string; // read-write
  writable: string[]; // extra read-write folders (the per-thread temp dir)
  readable: string[]; // read-only folders inside home (toolchains: ~/.bun, ~/.cargo, ...)
  hidden: string[]; // never readable or writable, even outside home or inside the workspace
  protected: string[]; // readable, never writable (desk's own guard-rail files)
  network: boolean; // outbound IP only; unix sockets and localhost stay closed either way
  readEnvFiles?: boolean; // true only when the owner lets this workspace's .env files be read; unset hides them
  // Set only for the browser's host and Chromium (browserPolicy, docs/spec/browser.md):
  // Chromium's two extra rules, and the owner's localhost ports it may reach.
  browser?: { localPorts: number[] };
};

// ---------- Models (src/model-types.ts) ----------

export type { ToolSupport, ModelInfo, ModelFacts, EffortMessage, ResponsesItem, ReplyContent, AssistantTurn, LlmRequest, LlmEvent, LlmResult, CompactResult, BackgroundCause, Llm } from "./model-types.ts";
export type { CompactionHow, ContinuesChat } from "./context-types.ts";

// ---------- Live wire protocol (WebSocket /api/live) ----------

// typing: the owner is typing in that chat, which holds other chats' messages back.
// open: every chat this tab's panes show, sent after hello and on each change;
// YOLO turns off in a chat no tab shows (docs/spec/yolo.md).
export type ClientFrame = { type: "hello"; after: number } | { type: "typing"; thread: string } | { type: "open"; threads: string[] };

export type PoolState = Extract<ServerFrame, { type: "pool.state" }>;

// The owner's live view of a chat's browser (docs/spec/browser.md, "Watching
// the agent's browser"): the page as a JPEG, the tabs as plain text, which tab
// is current, and whether the browser has the network.
export type BrowserView = { jpeg: string; tabs: { id: string; url: string; title: string }[]; current: string; network: boolean };

export type ServerFrame =
  | { type: "event"; event: StoredEvent } // durable, replayed then live
  | { type: "synced"; cursor: number } // replay finished; live from here
  | { type: "live.text"; thread: string; executionId: string; delta: string }
  | { type: "live.snapshot"; thread: string; executionId: string; text: string }
  | { type: "live.status"; thread: string; executionId: string; text: string }
  // How the machine is doing, never stored: sent when it changes, at most every 2 s (docs/spec/pool.md)
  | { type: "pool.state"; strain: "calm" | "busy" | "strained"; reason: string; deskPercent: number; totalPercent: number; memoryPercent: number; commands: number; cores: Record<string, number> }
  // A compaction is being written for the thread; before: its estimated tokens (docs/spec/compaction.md, decision 5).
  | { type: "compaction.live"; thread: string; state: "running" | "ended"; before: number }
  // A frame a second while the owner watches; null when the browser closes. Never stored, never sent to the model.
  | { type: "live.browser"; thread: string; view: BrowserView | null }
  | { type: "dev.restarting" } // dev mode: desk is draining to restart after a code change
  | { type: "dev.failed" }; // dev mode: desk failed to start after a code change
