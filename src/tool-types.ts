// Tools, permissions and the sandbox policy. Re-exported by src/types.ts.
import type { Database } from "bun:sqlite";
import type { EventData, StoredEvent } from "./event-types.ts";
import type { OwnerAsk, PeerStart, ThreadsSeam, ToolClaims } from "./peer-types.ts";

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
  readEnvFiles?: boolean; // the owner's switch for this workspace's .env, key and credentials files (sandbox/secret-files.ts); unset hides them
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
// unit: what cap and spent count; "turns" on an agent chat, which reports no tokens.
export type PermState = { mode: PermMode; pinned: boolean; cap: number; spent: number; unit?: "turns" };

// All paths are real paths (symlinks resolved). Your home folder is unreadable
// by default: commands see the workspace, the toolchain folders in `readable`,
// and the system outside home. A denied path is denied by its given and real path.
export type SandboxPolicy = {
  workspace: string; // read-write
  writable: string[]; // extra read-write folders (the per-thread temp dir)
  readable: string[]; // read-only folders inside home (toolchains: ~/.bun, ~/.cargo, ...)
  // The part of `readable` the owner opened on purpose (DESK_READABLE, a local
  // connector's readable list), at both ends. Secret files other than .env stay
  // readable under it on macOS, since the owner meant them (~/.aws for an AWS server).
  granted?: string[];
  hidden: string[]; // never readable or writable, even outside home or inside the workspace
  protected: string[]; // readable, never writable (desk's own guard-rail files)
  network: boolean; // outbound IP only; unix sockets and localhost stay closed either way
  readEnvFiles?: boolean; // true only when the owner lets this workspace's .env, key and credentials files be read; unset hides them
  // Set only for the browser's host and Chromium (browserPolicy, docs/spec/browser.md):
  // Chromium's two extra rules, and the owner's localhost ports it may reach.
  browser?: { localPorts: number[] };
};
