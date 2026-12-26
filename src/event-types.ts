// The event log's types: what an event is, the data each type carries, and the
// small records inside them. Re-exported by src/types.ts.
import type Anthropic from "@anthropic-ai/sdk";
import type { ContextEventData, ContinuesChat } from "./context-types.ts";
import type { AgentOption } from "./agents/options.ts";
import type { ModelFacts, ReplyContent } from "./model-types.ts";
import type { PairFolders, PeerPair, PeerPending, PeerStart } from "./peer-types.ts";
import type { Delivery, PermissionDecision, PermissionRule, PermMode, ToolDisplay, ToolImage, ToolKind } from "./tool-types.ts";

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

// What a chat can need from the owner (the needs.you event).
export type OwnerNeed = "approval" | "answer" | "sign-in" | "review";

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

// One Agent Skill a new chat found (docs/spec/m5a.md, "Pinning"). path: the
// real path of its folder; hash: sha256 of its SKILL.md then. modelInvocable
// false: the skill said disable-model-invocation, so the model can't load it.
// approved: a trusted folder's skill whose SKILL.md hash the owner approved in
// trust.json, so its text counts as the owner's.
export type SkillRef = {
  name: string;
  description: string;
  source: "home" | "workspace";
  path: string;
  hash: string;
  modelInvocable: boolean;
  approved?: true;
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
    profile?: ProfileRef; // the agent profile a model started it as (src/profiles/)
    kind?: "chat" | "btw" | "imported";
    // An imported chat (docs/spec/import.md, decision 3): a record of another
    // tool's chat, never sent to a model. cwd is text; desk never opens it.
    // agent: the agent it ran on, as the source wrote it ("kiro:<agent-name>"),
    // text that src/import/agent.ts reads before Continue acts on it (#142).
    imported?: { source: string; id: string; batch: string; createdAt?: string; updatedAt?: string; cwd?: string; agent?: string; format: 1 };
    // A new chat that carries an imported record as text (import.md, decision
    // 4). through: the last import.message it carries; summary: a summary chat;
    // from: the first it carries, when older ones were left out. at: the
    // message "Continue from here" was pressed on, when only that cut is carried.
    // inPlace: the chat stands in for its record, in the record's place in the list and pane (#127).
    continues?: { record: string; through: string; how: "whole" | "recent" | "summary" | "summarize"; summary?: string; from?: string; at?: string; inPlace?: true };
    continuesChat?: ContinuesChat; // continued from another chat with a summary (compaction.md, decision 11)
    // The endpoint the chat is pinned to (docs/spec/providers.md, decision 3).
    // Absent means "anthropic", so every older chat stays as it was.
    provider?: string;
    // A chat on an agent: the agent's own named agent (a Kiro custom agent)
    // each new session of the chat starts on, fixed for the chat's life
    // (docs/spec/acp.md, decision 13, #142). Absent: the agent's default.
    namedAgent?: string;
    // What the chat's system prompt pinned from the project instructions and
    // saved memories (docs/spec/memory.md, decisions 4 and 6). Absent on older
    // chats. instructions: [] or memory.off: the owner started it without them.
    instructions?: InstructionRef[];
    memory?: { ids: string[]; unreviewed: number; askAlways?: true } | { off: true };
    // The connector tools pinned with this chat (docs/spec/connectors.md,
    // decision 4). The request builder never reads it; `tools` is what's sent.
    connectors?: PinnedConnector[];
    // The skills the chat's system prompt listed or counted, read by the skill
    // tool; trusted: the owner trusted the chat's folder, so its skills were
    // listed by name (docs/spec/m5a.md, "Whose text is it?").
    skills?: SkillRef[];
    trusted?: true;
  };
  // The owner turned a connector off or on in this chat (connectors.md, decision 6).
  "connector.toggled": { id: string; on: boolean };
  // auto: desk took the title from the owner's first message, so redacting that message blanks it.
  "thread.renamed": { title: string; auto?: true };
  // The owner moved the thread out of the list, or back. Only while it is idle.
  "thread.archived": { archived: boolean };
  // The owner pinned a chat to the top of the list, or took it off. order is
  // its place among the pinned, lowest first; the route always picks it, so
  // the server and every browser read the same number. A pinned chat sent
  // again with another order is a reorder. Archiving a chat unpins it, and
  // restoring it does not pin it again.
  "thread.pinned": { pinned: false } | { pinned: true; order: number };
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
  // updatedAt: the chat's newest activity as this import saw it, which the list sorts by.
  "import.complete": { messages: number; hash: string; skipped?: Record<string, number>; updatedAt?: string };
  // Undo (hidden) or restore an import batch; nothing is deleted.
  "import.hidden": { batch: string; hidden: boolean };
  // The record sits under its source's chat `parent` (that chat's id in the
  // source) from here on; absent, at the top. Written when an import first
  // reads a parent, or a different one (import.md, decision 12).
  "import.parent": { parent?: string };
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
  // What the chat needs from the owner, typed by its model or agent through
  // the needs_you tool (issue #140); "none" takes it back, and the owner's next
  // message clears it. next is one line of the model's words, drawn as text.
  // The request builder never reads it. call: the needs_you call that wrote
  // it, so redacting that call blanks next too.
  "needs.you": ({ need: OwnerNeed; next: string } | { need: "none" }) & { call?: string };
  // The chat's permission mode from here on (docs/spec/yolo.md). Written only by
  // the owner's route, or by desk turning YOLO off: the chat was closed past the
  // grace period, the spending cap was reached, the disk ran low, or the chat
  // moved folders. Never by a tool. The request builder never reads it.
  "perm.mode_changed": {
    mode: PermMode;
    by: "owner" | "closed" | "cap" | "disk" | "moved";
    pinned?: true; // stays on when the chat is closed; off only when turned off
    capTokens?: number; // set when YOLO turns on from default: the cap for this session
    capTurns?: number; // in its place on an agent chat, which reports no tokens (acp.md, decision 4)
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
  // The model and thinking-level choices the agent reported when it opened a
  // session. Written when they differ from the chat's last ones, so the picker
  // reads them from the log.
  "agent.options": { agent: string; options: AgentOption[] };
  // The owner's pick for one of them, sent to the agent before its next turn.
  "agent.option_set": { configId: string; value: string };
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

// What a chat started as a profile read (docs/spec/m5a.md, "Profiles"). Its
// prompt, tools, model and effort are in thread.created itself; notes say
// what desk left out of the file, and why.
export type ProfileRef = { name: string; source: "desk" | "home" | "workspace"; path: string; hash: string; notes?: string[] };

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
