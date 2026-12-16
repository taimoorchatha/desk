// Shared contracts for M1. Every module imports these; change them only by
// agreement, because parallel work depends on them staying put.
import type Anthropic from "@anthropic-ai/sdk";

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

// Data shapes of the M1 event types, keyed by type.
export type EventData = {
  // workspace and tools are new in M2; threads created in M1 have neither (no tools).
  // tools holds the full definitions as sent to the model: a later desk version that
  // rewords a tool must not change an existing thread's history.
  "thread.created": { title: string; model: string; effort: Effort; system: string; workspace?: string; tools?: Anthropic.Tool[] };
  "thread.renamed": { title: string };
  // delivery is new in M2: "steer" joins the running reply at its next step,
  // "queue" waits for it to finish. Absent means "steer".
  "msg.user": { text: string; clientId: string; delivery?: Delivery };
  // Stored before a tool runs, so a crash mid-call is visible on restart.
  "tool.started": { executionId: string; callId: string; name: string; input: unknown; title: string; kind: ToolKind };
  // M3: an operator note appended to the conversation (sent as user text after
  // the next user message), e.g. "files were rewound to before step 4".
  "msg.system": { text: string };
  // M3: a tool call is waiting for the owner. Answered by exactly one perm.answered.
  // summary is the command line or path; an "always" answer allows each of `asks`.
  "perm.asked": { executionId: string; callId: string; askId: string; tool: string; reason: string; summary: string; asks: string[] };
  "perm.answered": { askId: string; decision: PermissionDecision };
  // M3: "allow always" adds a rule to the thread; rules apply in order, last match wins.
  "perm.rule": { rule: PermissionRule };
  // M3: a snapshot of the workspace taken before a step's tools ran.
  "checkpoint.created": { executionId: string; step: number; commit: string };
  // commitBefore records the files just before the rewind, so it can be undone.
  "checkpoint.restored": { checkpointEventId: string; files: string[]; commitBefore: string };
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
  };
  "execution.started": { executionId: string };
  // Release Y: the thread's effort or model from its next reply on. Appended only
  // while it is idle; the system prompt and tools stay as pinned at thread.created.
  "thread.effort_changed": { effort: Effort };
  "thread.model_changed": { model: string };
  "msg.assistant": {
    executionId: string;
    // Which provider package produced it (absent = "anthropic"). Reasoning blocks
    // are only ever sent back to the provider that made them.
    provider?: string;
    model: string;
    content: Anthropic.ContentBlock[]; // exactly as the API returned it
    stopReason: string | null;
    usage: Usage;
  };
  "execution.ended": {
    executionId: string;
    outcome: "done" | "stopped" | "failed" | "cut";
    error?: string;
  };
};

export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

export type ThreadSummary = {
  id: string;
  title: string;
  model: string;
  updatedAt: string; // HLC of the newest event
  running: boolean;
};

// ---------- Tools (M2) ----------

export type Delivery = "steer" | "queue";

// ACP's tool kinds, so a later ACP adapter stays thin.
export type ToolKind = "read" | "edit" | "search" | "execute" | "other";

export type ToolDisplay =
  | { type: "diff"; path: string; before: string; after: string }
  // sandboxed and network (M3) say how the command ran; older events lack them.
  | { type: "command"; command: string; exitCode: number | null; stdout: string; stderr: string; sandboxed?: boolean; network?: boolean }
  | { type: "files"; paths: string[] };

export type ToolCtx = {
  workspace: string; // absolute, real path; file tools stay inside it
  thread: string;
  signal: AbortSignal; // aborted on Stop; tools should finish quickly when it fires
  // Content hash of each file as the model last read or wrote it, per thread.
  // edit/write refuse a file that changed since, so the model never edits blind.
  seen: Map<string, string>;
};

export type ToolResult = { output: string; isError?: boolean; display?: ToolDisplay };

export type ToolDef<Input = any> = {
  name: string; // snake_case, stable: it is part of every thread's pinned tool list
  description: string; // says when to use it, not just what it does
  inputSchema: Record<string, unknown>; // JSON Schema sent to the model
  parse(input: unknown): Input; // validates model output; throws a readable Error
  kind: ToolKind;
  parallel: boolean; // true only for tools that change nothing
  title(input: Input): string; // one line for the timeline, e.g. "read src/main.ts"
  run(input: Input, ctx: ToolCtx): Promise<ToolResult>;
};

// ---------- Permissions and sandbox (M3) ----------

export type PermissionEffect = "allow" | "ask" | "deny";
// "cancelled" is written by Stop or a restart while the ask was still open.
export type PermissionDecision = "allow_once" | "allow_always" | "deny" | "cancelled";

// `match` is a glob on the call's resource: a workspace-relative path for file
// tools, the command line for run_command, "network" for network access.
export type PermissionRule = { tool: string; match?: string; effect: PermissionEffect };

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
};

// ---------- Models ----------

// efforts: the levels the model takes, from the model list; empty if it takes none.
export type ModelInfo = { id: string; name: string; contextWindow: number; efforts: Effort[] };

// A per-message effort change (beta): a system message with no content that sets
// the effort from where it sits, so the cached prefix before it still holds.
export type EffortMessage = { role: "system"; content: []; output_config: { effort: Effort } };

export type LlmRequest = {
  model: string;
  effort: Effort; // top-level; effort messages override it from where they sit
  system: string;
  messages: (Anthropic.MessageParam | EffortMessage)[];
  tools: Anthropic.Tool[]; // pinned when the thread was created; empty for M1 threads
  maxTokens: number;
};

export type LlmEvent =
  | { type: "text"; delta: string } // visible answer text
  | { type: "status"; text: string }; // e.g. "rate limited; retrying in 15s"

export type LlmResult = {
  model: string;
  content: Anthropic.ContentBlock[];
  stopReason: string | null;
  usage: Usage;
};

export interface Llm {
  listModels(): Promise<ModelInfo[]>;
  stream(req: LlmRequest, onEvent: (e: LlmEvent) => void, signal: AbortSignal): Promise<LlmResult>;
}

// ---------- Live wire protocol (WebSocket /api/live) ----------

export type ClientFrame = { type: "hello"; after: number };

export type ServerFrame =
  | { type: "event"; event: StoredEvent } // durable, replayed then live
  | { type: "synced"; cursor: number } // replay finished; live from here
  | { type: "live.text"; thread: string; executionId: string; delta: string }
  | { type: "live.snapshot"; thread: string; executionId: string; text: string }
  | { type: "live.status"; thread: string; executionId: string; text: string }
  | { type: "dev.restarting" } // dev mode: desk is draining to restart after a code change
  | { type: "dev.failed" }; // dev mode: desk failed to start after a code change
