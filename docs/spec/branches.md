# Branches, the tree, and /btw tangents

The owner, 2026-12-16:
- "we also need the fork/tree capability, to fork chats off a branch, and jump to different branches like pi."
- "we also need a /btw for subtasks. by the way opens a tangent, and we need to make that UI crisp as well."

This spec lets you:
- **Fork a chat at any message,** yours or the model's, into a new branch. The branch shares the history up to that point without copying it, and the original stays exactly as it was.
- **See a chat as a tree and jump between its branches** in a pane, by mouse or keyboard.
- **Ask `/btw <question>`:** a tangent that sees the conversation so far and answers in a side panel. It never adds anything to the main thread's history, and you can dismiss it or turn it into a branch.
- **Start `/subtask <task>`:** a branch with tools that works in the background. You choose when its result goes back to the main chat.

Status: built (TA to TD merged; TE ran G220 to G234 on the fake model, see "As built, from TE's run"); reviewed once (see "Review log" at the end). Package letters run from **TA** to **TE** (BA is M5a's). Golden paths run from **G220** to **G234**. G170 was the requested start, but G170 to G179 belong to workspace-change.md, G180 to G193 to signin.md and G194 to G207 to hosted.md.

Read first:
- `docs/principles.md`, `CLAUDE.md` (the invariants);
- `docs/spec/m2.md` (the conversation rules), `docs/spec/m3.md` (checkpoints, rewind, redaction, operator notes);
- `docs/spec/m5a.md` (child threads, `kind`, BI), `docs/spec/chats.md` (peers, claims), `docs/spec/workspace-change.md`;
- `docs/spec/tonight.md` (waves and file ownership);
- on main: `src/types.ts`, `src/loop/request.ts`, `src/loop/reply.ts`, `src/loop/thread-cache.ts`, `src/store/events.ts`, `src/store/redact.ts`, `src/http/routes.ts`, `src/web/store.ts`, `src/web/packages/chat-view/*`, `src/web/packages/panes/*`.

## What other tools do (research, 2026-12-16)

| Tool | Branch model | Tangent | What desk takes from it |
|---|---|---|---|
| pi (earendil-works/pi) | One append-only JSONL file per session. Entries form a tree by `id`/`parentId`. The leaf is held in memory only, so reopening lands on the last append. Only the active root-to-leaf path goes to the model. `/tree` moves in place; `/fork` and `/clone` make a new file with `parentSession`. | none in core | The path-only context, append-only storage, children ordered by time, and the tree's keys. |
| oh-my-pi | pi's tree. The header records `forkTrigger` (`fork`, `btw`, `tan`, …). | `/btw` answers from the session context, never touches the transcript, and keeps the cache key. It can be promoted to a branch. The web UI shows it as a foldable note in time order. `/tan` clones the session into a background agent. | The /btw rules, promotion to a branch, and notes that come back folded after a reload. |
| Claude Code | No tree. `/branch` and `--fork-session` copy the transcript into a new session. | `/btw` has no tools, its exchanges never enter history, it works while a reply runs, and it appears in an overlay (keys: `c` copy, `f` fork, Shift+←/→ to step). `/subtask` forks a subagent with full history whose final result returns as one message. | The tangent UX and the keys, and a subtask that runs in the background. |
| ChatGPT | A node map with `current_node` saved on the server. Edits and regenerations are siblings. "Branch in new chat" copies history up to a point. | | Inline `‹ 1/2 ›` arrows. When they were hidden in 2026, users complained. |
| Claude.ai, Open WebUI, LibreChat | Siblings with inline arrows. Open WebUI saves `currentId`; LibreChat keeps it as client state only. | | Arrows under the edited message, and "fork into a new chat". |
| Zed | Linear. Editing truncates, so the abandoned path is lost. | | What not to do. |
| Loom | A full tree editor with Left/Right/Up/Down to move by parent, child and sibling. | | The keys for the tree popover. |

Sources: the research note behind this spec (pi `docs/session-format.md`, `sessions.md`, `src/core/session-manager.ts`; oh-my-pi `docs/tree.md`, `docs/slash-command-internals.md` §11; code.claude.com interactive-mode "Side questions with /btw", sub-agents "Fork the current conversation", checkpointing, sessions; OpenAI community threads 403144, 1374666 and 1394743; docs.openwebui.com chat export format; librechat.ai/docs/features/fork; zed `acp_thread.rs`; socketteer/loom). I also checked one API fact: platform.claude.com, "Tool use with prompt caching", says "Changing `tool_choice` → invalidates the messages cache". /btw below depends on it.

## The design in one paragraph

A branch is a thread of its own whose `thread.created` names where it forked: the thread it came from, the last conversation item it keeps, and the last event it reads. desk never copies or changes the parent's events. Instead, a pure function, `branchView`, builds the branch's history:
- the parent's history up to the fork point;
- every later redaction of something in that part;
- the branch's own events.

The request builder (`request.ts`) doesn't change at all: the reply loop gives it a branch's view instead of the branch's raw events. The branch's `thread.created` copies the root's pinned system prompt and tools byte for byte. So its first request is the parent's request at that point plus what's new, and it reads the parent's prompt cache. Because each branch is its own thread, reply.ts stays the one owner of reply state, and branches of one chat can run side by side. A /btw is a short-lived branch of kind `btw`:
- it forks at the last complete step;
- its tools are declared exactly as the main thread's (so the cache holds), but desk never runs them;
- it shows only in a side panel.

## Why a thread per branch, not a tree inside one thread

pi, ChatGPT and Open WebUI keep the tree inside one conversation and move a leaf pointer. desk doesn't, for four reasons:
1. **Reply state.** reply.ts tracks one execution per thread, and that is invariant 4. A tree inside one thread would need either one reply per tree (so a branch couldn't run while you read another) or a second owner of reply state.
2. **The prefix property** (invariant 3) is defined per thread: request N must be a prefix of N+1. With a moving leaf, every switch would start a new chain inside one thread, and the tests would have to say "except after a switch". With a thread per branch, each branch's chain is exactly a thread's chain.
3. **Everything else is already per thread:** panes, the sidebar, file claims, peers, `seen` maps, rewind, archive and the usage line. A branch gets all of them for free.
4. **No copy.** Copy-on-fork (Claude Code's `/branch`, ChatGPT's "Branch in new chat") is what the task rules out. The view gives the same isolation without duplicating history: redaction then reaches every branch at once, and the log doesn't grow with each fork.

The tree is still one thing to the owner. A chat is its root thread plus every branch forked from it, transitively. The sidebar shows the chat once, and the tree shows the branches.

## The events

```ts
// src/types.ts, additive.
"thread.created": {
  ...                                    // as today
  kind?: "chat" | "btw" | ...;           // M5a's union gains "btw"; absent means "chat"
  // Present on a branch. Its system, tools, model and effort are copied from the
  // root's thread.created unchanged, so the request bytes match; its workspace is
  // the folder its parent was in at the fork point.
  branch?: {
    chat: string;          // the root thread of this chat
    from: string;          // the thread whose view this branch forked
    after: string | null;  // the last conversation item it keeps, an id in from's view; null keeps none
    through: string;       // the last event of from's view it reads
    how: "after" | "edit" | "btw" | "subtask" | "promote";
    clientId?: string;     // the creating request's, so a retried POST finds it
  };
};
// "Send result to main" on a finished subtask is chats.md's peer.pending; no new event.
// checkpoint.restored gains forBranch?: string (see "A branch's files").
```

- **Ids, not cursors.** `after` and `through` are event ids, so they mean the same thing on every machine (cloud.md: cursors never leave a node).
- **Why both `after` and `through`.** "Edit this message" keeps everything up to the message *before* it: the effort change you made, and the rewind note that was waiting to go out with your message. Those sit after the previous item in the log but before your message. `through` marks how far to read, and `after` marks which conversation items to keep.
- **`from` isn't normalised to the thread that stores `after`.** Forking B at a point B inherited from the root makes the new branch a child of B in the tree. The sibling switcher (below) groups by `after`, so it still shows the two as alternatives at that point.

## The view: `src/branches/view.ts` (pure, no Bun APIs)

The browser imports this file too.

```ts
export const INHERITED: string[];   // core event types a branch inherits (below)
export function forkPrefix(fromView: StoredEvent[], after: string | null, through: string, inherits: Set<string>): StoredEvent[];
export function branchView(eventsOf: (thread: string) => StoredEvent[], thread: string): StoredEvent[];
export function forkPoint(view: StoredEvent[], at: string, how: "after" | "edit"): { after: string | null; through: string } | { refused: string };
export function lastCompleteItem(view: StoredEvent[]): string | null;   // for /btw and /subtask
```

### `forkPrefix`, step by step

1. **Read up to `through`.** Take `fromView` up to and including `through`, in the view's order.
2. **Keep only inherited types.** These are the core list below, plus each package's `branchInherits` entries, registered through one list as `redactFields` is. An unknown package event type isn't inherited. Its data stays in its own thread, so principle 2's "data outlives code" holds.
3. **Cut the conversation at `after`.** Run `conversationOrder` on what's left. Keep the items up to `after`, with `after`'s own tool results. Drop every later item, and every `msg.user` the order leaves out (a queued message still waiting). With `after: null`, drop every item. A dropped reply takes its step's events with it: its `tool.started`s, the `perm.asked` and `perm.answered` of its calls, and its `checkpoint.created`. Otherwise the branch would show a tool card with no reply, or offer a rewind to a point that isn't in its history. A `perm.rule` stored before `through` stays: it is the owner's standing answer, not part of a step.
4. **Nothing open comes along.** Drop an `execution.started` whose `execution.ended` wasn't kept, and a `perm.asked` whose `perm.answered` wasn't kept. Work still open in the parent belongs to the parent: the branch never shows a "replying" state or an approval card it can't answer.
5. **Later redactions come along.** Add every `event.redacted` in `fromView` *after* `through` whose target was kept. This applies recursively, because `fromView` already holds its own ancestors' redactions. See "Redaction across branches".

`branchView(B)` is B's own events plus `forkPrefix(branchView(from), after, through)`, sorted by cursor. On one machine that puts the inherited events first (they were all stored before B existed), then B's events, with each late redaction at its own position. B's `thread.created` sorts among B's events; nothing reads its position, since the builder and `threadSettings` find it by type. The builder compares cursors only to order notes, effort changes and redactions, and cursors are global per machine, so those comparisons hold across threads. A thread without `branch` is its own view.

**Inherited core types:**
- `thread.model_changed`, `thread.effort_changed`, `thread.workspace_changed`;
- `msg.user`, `msg.assistant`, `tool.started`, `tool.ended`, `msg.system`;
- `execution.started`, `execution.ended`;
- `perm.asked`, `perm.answered`, `perm.rule`;
- `checkpoint.created`, `checkpoint.restored`, `event.redacted`;
- `tools.changed` (M5a BD).

**Not inherited:**
- `thread.created`: the branch has its own;
- `thread.renamed`, `thread.archived`;
- `peer.*`, `peers.muted`, `file.claimed`, `file.released`;
- everything else.

So:
- the branch's next reply uses the model and effort that were current at the fork point;
- your earlier "Always" answers still hold in the branch, because they're part of the conversation you forked;
- pairs, mute and claims start fresh, because they belong to a chat, not to a conversation. Open question 6 covers this.

### `forkPoint`: where you may fork

| You click | `how` | `after` | `through` | Refused when |
|---|---|---|---|---|
| **Branch from here** on a reply | `after` | the reply | its last `tool.ended`, or the reply itself if it called no tools | Its step is still running: "This step is still running. Branch from it when it ends." |
| **Retry in new branch** on your message | `after` | your message | your message | It is a queued message still waiting (below). |
| **Edit in new branch** on your message | `edit` | the item before it in the order, or `null` | the event just before it in the view | It is a queued message still waiting (below). |
| (from /btw and /subtask) | `btw`, `subtask` | `lastCompleteItem(view)`: the newest item whose step has all its results | the end of that item's step | There is no item yet: "Nothing to ask about yet. Send a message first." |

- **`through` never cuts before a kept item.** The log order and the conversation order differ for a steer (placed after the results of the step it arrived during, which may be stored after it) and a queued message (placed after its execution's `execution.ended`). So the `through` in the table is a minimum: `forkPoint` moves it later to the newest of every kept item, its tool results and, for a kept queued message, the `execution.ended` it waited for. Without this, "Edit" on a steer or "Retry" on a queued message would read up to a point where `after` isn't yet in the order, and step 3 would drop it.
- **A queued message still waiting** (its execution hasn't ended) has no place in the order yet. Edit and Retry on it are refused: "This message is waiting for the reply before it. Branch from it when that reply ends."
- **Branch from here on a reply that called tools,** in an execution that went on to more steps, keeps the reply's results. The branch's view then ends with results the model hasn't answered, so `needsReply` is true but nothing runs. That's the same state as a chat after a failed reply: your first message joins the results in one user turn, and a message from another chat waits until then (`takeMessage` treats it as busy). The fork route starts nothing.
- **You can fork at another chat's released message** with "Branch from here" or "Retry". You can't edit it, because it isn't your text.
- **A child chat can be branched** (child-chats.md, 2026-12-20): it is a chat with a link to its parent, and a branch of it is a branch of that chat, with the child's own `root`. **A workflow child** (`parent.by: "workflow"`, Ultracode's agents and run thread, ultracode.md) **can't**: "This thread works for <parent>. Branch the chat it works for." Neither can a `btw` thread, apart from "Continue as a branch" below. The fork route refuses a workflow child with 409 and those words, and the branch buttons don't show there (#117).
- **A chat on an ACP agent can be branched** (#117): the branch's agent opens a new session, and the route stores the kept part as a carried note its first turn sends (acp.md, "Branches open a session of their own").
- **Depth:** at most 16 forks between a branch and its chat's root by default: "This branch is 16 forks deep. Branch from an earlier branch instead." This bounds the recursion in `branchView`. See "Limits are the owner's" below and open question 13.

### Limits are the owner's

Per the principle "Guard rails are defaults, not limits", every number this spec caps is a setting in `~/.desk/settings.json`, with these defaults:

| Setting | Default | Caps |
|---|---|---|
| `branches.maxDepth` | 16 | forks between a branch and its root |
| `btw.maxAtOnce` | 2 | side questions answering at once per chat |
| `btw.maxSteps` | 3 | steps in one side-question execution |

They are read through new-thread.md's settings file. If that hasn't merged, they are constants in `src/branches/view.ts` and `src/branches/btw.ts`, and the wiring follows when it lands. Only the owner changes them, in Settings or the file; no route a tool or peer can reach writes them. A value above its default shows as a muted line where it applies (the tree's footer, the panel's header), so a loosened cap is never invisible.

## What a branch's first request looks like

- **The prefix is the parent's exact bytes.** `system` and `tools` are copied from the root's `thread.created`. The top-level `model` and `effort` come from the same fold `threadSettings` already does. The messages are the inherited items, built by the same `buildRequest`. So the branch's first request is the request the parent sent at that point, with the branch's new content after it.
- **Cache.** The adapter puts one cache breakpoint on the system prompt and automatic caching on the conversation (`src/llm/anthropic.ts`). A branch request finds the parent's entry within the lookback window: the request that produced the reply ended two blocks before the end of the branch's first request. So within the 5-minute TTL of the parent's last use of that point, the branch reads the cache and writes only what is new. An older fork point is written once again at 1.25 times its input price, and then shared by every later request on that branch. The usage line shows which happened.
- **The prefix property holds on each branch.** The inherited part is fixed at `through`. Nothing the parent does later changes it, except a redaction, which is M3's one exception and restarts the property there, as it does today.
- **Branches don't share a cache after they diverge.** Each one caches its own continuation. That is the API's rule, not desk's.

## The reply loop and the store

- **`src/loop/thread-cache.ts` gains `viewOf(thread)`.**
  - It builds a branch's inherited part once and keeps it, since the part is fixed, then appends the thread's own events as `eventsOf` does today.
  - A published `event.redacted` drops the cached view of every branch whose ancestry includes that thread. The cache keeps a `dependents` map, filled as views are built. This check runs before today's `if (!events) return`: the parent's own events may have left the cache while a branch's view of them is still held, and that view holds the old, unredacted data objects.
  - Cached views count toward `CACHED_THREADS` like threads, so memory stays bounded.
  - Invariant 5 holds: a step reads the cached view, and rebuilding it after a restart costs one read of the ancestors, the same as `threadEvents` today.
- **reply.ts and asks.ts read `viewOf` wherever they read `eventsOf` today.** That covers `step`, `run`, `settle`, `needsReply`, `endsWithMessageSince`, `endOpenCalls` and `resume`, plus asks' rule reads.
  - `endOpenCalls` still ends only this execution's calls, so an inherited, already ended call is never ended twice.
  - reply.ts is at 478 lines. TA3 first moves `runCall` and `checkpoint` into `src/loop/calls.ts` as a pure move, as CL did.
- **The `seen` map is per thread,** so a new branch starts empty. Its model must read a file before it can edit it, so a branch can never edit blind from a parent's stale view. No new code is needed for this.
- **`read_message` looks only in the branch's own thread** (`seam.ts` reads `peer.pending` there). An inherited message from another chat can't be read again from the branch, but what the parent read is already in the inherited history. A branch never answers an inherited question: the parent's execution owns it.
- **The projection.** A migration with the next free `core-00N` id adds four columns to `threads`: `chat TEXT`, `branch_from TEXT`, `branch_after TEXT` and `kind TEXT`. If M5a's BC added `kind` first, it's reused.
  - `project()` fills them from `thread.created`. For a thread that isn't a branch, `chat` is its own id.
  - `listThreads` returns them, and `ThreadSummary` gains `chat?`, `branchFrom?`, `branchAfter?` and `kind?`.
  - EP's rebuild test covers the columns.
- **M7's builder version.** `request.ts` doesn't change, but a release without `branchView` would build a branch's request from its own events only, which is wrong. So TA3 raises `REQUEST_BUILDER_VERSION` if M7 has landed, and an older release then refuses branch threads cleanly.

## The routes

New file `src/http/branches.ts`, spread into `createRoutes` with one line, as EL's `threads.ts` is. Every route passes `guarded()`.

| Route | Body | Returns |
|---|---|---|
| `POST /api/threads/:id/branch` | `{at: string, how: "after" \| "edit", files?: "keep" \| "rewind", checkpointFiles?: string[], clientId}` | `{thread, draft?}`. `draft` is the edited message's text, for "Edit in new branch". |
| `POST /api/threads/:id/btw` | `{text: 1..20000, clientId}` | `{thread}` |
| `POST /api/threads/:id/subtask` | `{text: 1..20000, clientId}` | `{thread}` |
| `POST /api/threads/:btw/promote` | `{text?: 1..20000, subtask?: boolean, clientId}` | `{thread}`, the new branch |
| `POST /api/threads/:branch/send-result` | `{}` | `{message}` (see Subtasks) |
| `GET /api/threads/:id/shared?event=<id>` | | `{branches: [{id, title, archived}]}`: every thread of the chat whose view holds that event, archived ones included (they send it again if restored), for the redaction dialog |

- **A retried POST makes nothing twice.** As with messages, a client retrying after a dropped response must not get a second branch. Each creating route first looks for a thread of this chat whose `thread.created` carries the same `clientId` (a new optional field, `branch.clientId`) and returns it if found.
- **Each body is validated** with zod at the boundary: ids at most 200 characters, `checkpointFiles` at most 1000 entries.

`POST /api/threads/:id/branch`:
- **404** for an unknown thread or `at`.
- **400** for a refused fork point, with its text from `forkPoint`.
- **409** for a workflow child or a `btw` thread, or past the depth limit.
- **"rewind" (412 and 409).** With `files: "rewind"`, the route rewinds the parent first. It answers 412 with the new list when `checkpointFiles` no longer matches, exactly as M3's rewind does, and 409 while any thread of the chat in that folder runs (see "One writer per folder during a rewind").
- **What one fork writes,** in one transaction, then published:
  1. `thread.created` for the new id, with `title` set to the default title, so the first owner message names it through `autoTitle`'s `thread.renamed {auto: true}` (it reads only the branch's own events). This holds for `btw`, `subtask` and `promote` too. No title is ever stored from someone's text at creation, because redaction blanks only an `auto` rename: a question copied into `thread.created.title` would survive redacting the question, in the chip, the tree, the panel and the projection.
  2. **The files note,** only when the parent's view holds a `checkpoint.created` after `through`, meaning later steps may have changed files and they weren't rewound: `msg.system`, "This conversation was branched from an earlier point. Files in the workspace may have changed since then; re-read files before editing them." It is placed, as all notes are, after the branch's first `msg.user`, so the shared prefix is untouched.
  3. **For "Retry in new branch":** nothing else. The route then calls `replies.start(branch)`. The view ends with your message, so `needsReply` is true.

## A branch's files (checkpoints and rewind)

Does forking a conversation also fork the workspace's files? There are four options:

| | What happens | For | Against |
|---|---|---|---|
| **A. Shared folder** (Claude Code `/branch`) | The branch works in the same folder, with the files as they are now. | No cost or setup, and it matches how chats already share a folder (chats.md claims). | The branch's history may describe files that have since changed. |
| **B. Branch and rewind files** (Claude Code's "Fork session and rewind code") | Restore the folder to its state at the fork point, then branch. | The branch's history and the files agree. | It changes files under the parent and every chat in that folder. |
| **C. A folder of its own** | Check out the fork point's checkpoint from the shadow repo into a new folder, and make it the branch's workspace. | True isolation. | Ignored folders (`node_modules`, `dist`, `.venv`) are missing; it costs disk; and changes need a merge-back, which is M7's worktree flow. |
| **D. A git worktree per branch** (M7) | C, through M7's worktree and merge-back review. | The real answer for parallel code work. | Needs M7. |

**Recommendation: A by default, B as an explicit choice, D when M7 lands. Not C.**
- **A is safe by structure.** Each branch has its own `seen` map, so it must read before it edits. File claims stop two branches writing one file at once. The files note tells the model.
- **B reuses M3's rewind unchanged.** "Rewind files to this point" restores the first `checkpoint.created` after `through` in the parent's view, which is the files as they were right after the fork point. It runs as an ordinary rewind *in the parent*, and the parent is the one whose files changed under it:
  - `checkpoint.restored` gains `forBranch: <new id>`;
  - the parent's note becomes "The owner rewound workspace files to an earlier point of this conversation to start another branch from there; 3 files were restored. Re-read files before editing them.";
  - the parent's timeline shows "Files rewound for branch "<title>"", with M3's undo.

  The branch forks with `through` before that restore, so it never sees the note, and it doesn't need it: its history and the files now agree.
- **Rewind inside a branch.** A branch can rewind to an inherited checkpoint, because it's in its view. `findCheckpoint` reads `viewOf`. The rewind changes the shared folder, so the confirm adds: "This folder is shared with main and 1 other branch; their files change too."

### One writer per folder during a rewind

Today's rewind holds only its own thread (`replies.hold`), and restoring files is async. With branches, main and a subtask routinely run in one folder, so a sibling could start a step and write files while the restore runs. So every rewind on any thread of a chat, the root included, and the fork route's "rewind":
- answers 409 while any thread of the chat's family (every thread with the same `root`: the chat, its branches, and the chats started above and under it, child-chats.md decision 11) whose current folder is the rewound folder runs: "Stop the replies in this chat's branches that work in ~/ws-a first." A `btw` thread doesn't count: it changes no files;
- holds every one of those threads, not just its own, until the note is stored, and releases them all in `finally`. A message posted meanwhile waits, as it does today.

Other chats in the same folder are M3's existing gap, not widened here. Siblings don't get the rewind note; their empty or stale `seen` hashes already force a re-read before any edit.

**Checkpoints at once.** Two threads of one chat can now snapshot one folder at the same moment, into one shadow repo. TA3 checks whether two concurrent `snapshot` calls on one folder can collide on the shadow repo's index. If they can, it queues snapshots and restores per folder in `src/checkpoints/` (a promise chain keyed by the real path), with a test.
- **With workspace-change (WA).** A branch starts in the folder its parent was in at the fork point: its `thread.created.workspace` holds that folder, and the inherited moves fold to the same value. A branch or its parent moving later moves only that thread.

## /btw: a tangent that never touches the main thread

### What happens

1. You type `/btw what does seen hold again?` in any chat's composer and press Enter. This works while a reply runs; `/btw` never steers.
2. `POST /api/threads/:main/btw` creates a `btw` thread, forked at `lastCompleteItem(view)`: everything except the step still running. It then writes, in one transaction:
   - `thread.created {kind: "btw", branch: {how: "btw", clientId, …}, title: <the default title>}`. `autoTitle` then names it from the question, as `auto`, so redacting the question blanks its chip too;
   - the side-question note, `msg.system`, stored before the question so that it goes out right after it: "The owner is asking this on the side, as a "by the way" question. Answer it briefly from the conversation so far. Don't call tools: they won't run here. Nothing said here reaches the main conversation.";
   - `msg.user {text: <question>, clientId}`.

   Then `replies.start(btw)`.
3. reply.ts runs it like any thread, beside the main thread's running reply. For a `btw` thread, one rule changes. Every tool call gets `tool.ended {status: "error", output: "Side questions can't use tools, so this didn't run. Answer from what the conversation already shows, or say what you'd need to check."}` without asking, without a checkpoint, without a claim and without running. A `btw` execution has at most `btw.maxSteps` steps (3), then ends `done` with "the side question used its 3 steps". The rule lives in `src/branches/btw.ts` (`refuseCalls`), and reply.ts gains about 4 lines.
4. The answer streams into the side panel. The main thread's log gains nothing.

### Why the tools stay declared

The API docs say a change to `tool_choice` invalidates the messages cache, and a change to `tools` invalidates everything. A tool-less request would therefore read the whole conversation at full price. So a btw request is the main thread's exact prefix, tools included, plus the question and the note. The note and the refusal keep the model from acting.

### Follow-ups and topics

- **A follow-up** is an ordinary message to the btw thread. It sees the main conversation as it was when the topic began, plus the topic so far. Sent while the topic is still answering, it goes as `delivery: "queue"`, so it waits for the answer instead of steering it.
- **A new `/btw` starts a new topic** at the current point. The panel says this: "Sees this chat up to 14:02".
- **Limits.** At most `btw.maxAtOnce` (2) side questions answer at once per chat, counting every thread with the same `chat`. A third gets 409: "Two side questions are already being answered. Wait for one to finish."
- **Peers.** A `btw` thread isn't a chat for peers (`seam.ts` refuses it as a target and leaves it out of `list_chats`). The messages route accepts follow-ups to it. M5a's 409 for "kind isn't chat" gains this exception.

### Leaving a topic

| Action | What it does |
|---|---|
| **Close** (× or Esc) | Hides the panel. The topic stays as a chip in the main timeline (below). This is view state, kept in localStorage `desk.btw.open.<chat>`, like the pane layout. |
| **Discard** | Stops the topic if it's answering, then archives the btw thread (EL's `thread.archived`, whose 409 while running is why it stops first). Its chip goes. It is listed in the panel's "⋯ › Show discarded (N)", where Restore brings it back. |
| **Continue as a branch** | `POST /api/threads/:btw/promote`. This forks a branch (`how: "promote"`) after the topic's last item, writes the promote note ("The owner turned the side question above into a branch of its own. Your tools work again from here, and this branch continues separately from the main conversation."), adds the follow-up box's text, or "Go ahead.", as your message, starts it, archives the btw thread, and opens the branch in this tab. 409 while the topic is answering: "Wait for the answer, or stop it, before continuing it." |
| **Run as a subtask** | The same route with `subtask: true`: the promote note, then the subtask note (below), then your message. The branch runs in the background and stays in the panel as a subtask topic. |

### Subtasks: `/subtask <task>`

- **Starting one.** `POST /api/threads/:main/subtask` forks a branch (`how: "subtask"`) at `lastCompleteItem`. It writes the subtask note and your task as your message, then starts the branch without opening a tab. The note says: "The owner started this branch as a side task while the main conversation goes on. Do the task below, then end with a short report. The main conversation may be changing files in the same folder at the same time."
- **It's a full branch:**
  - it has its tools and its own approvals;
  - claims keep it and the main thread from overwriting each other;
  - Stop on it stops only it.
- **Which thread is "main".** The thread you typed `/subtask` in, `branch.from`, which may itself be a branch. The button names it: **Send result to "<title>"**, shortened here to Send result to main.
- **Sending the result back.** The result goes back only when you click **Send result to main**. desk doesn't send it on its own, so the main thread grows only when you choose (open question 5). The route sends the subtask's last reply text to `branch.from` through chats.md's seam, as `deliverPeer({target: from, kind: "send", text, call: "result-<executionId>", approved: true})`, with origin the subtask's last execution and hops 0. `approved: true` because the click is the owner's approval: if either thread has moved folders (WA), no pair prompt blocks it. So:
  - it waits until the main chat is free;
  - it arrives as "a message from chat "<subtask title>"";
  - the main model reads it with `read_message`, inside a `tool_result`.

  That is the trust rule for text you didn't write: the subtask may have read a hostile file. The route returns 409 while the subtask runs; 409 "Already sent" when a `peer.pending` with this execution's `call` exists, so a double click sends once and a later execution's result can still go; and 409 with "The main chat was made before chats could message each other" when main lacks `read_message`.

## The UI

### Principles for crisp

- **One thing in focus.** The main composer always talks to the thread in its tab. A tangent has its own input inside its panel, so Enter never sends to an unexpected place.
- **A running reply shows only in its own thread.** A pane renders a branch's inherited messages, but its "replying" state, live text (`live.text` frames), Stop button and Esc all go by the tab's own thread id, never by `event.thread` of what it renders. A parent replying after the fork point shows nothing in the branch, a running subtask or side question doesn't make main look busy, and Stop in a tab stops only that tab's thread.
- **Esc belongs to what has focus.** ES binds Esc to Stop with `inInputs: true` while the tab's thread runs. Inside the tangent panel and the tree popover, their own Esc wins and ES's never fires, so closing a popover or stopping a side question can't stop main.
- **Nothing moves under the reader.** Forking or asking `/btw` never reorders the timeline you're reading. When the panel docks and the messages narrow, the scroll stays anchored to the message at the top of the view.
- **Everything has a key, and every key is a `keybinding` contribution** (ES), so you can rebind it.
- **Plain text everywhere.** Titles, snippets, questions and answers render through the Markdown renderer or as text, never as HTML.

### Actions on messages (`event.action` slot, package `branches`)

Under each message, on hover or focus, beside Copy and Redact:

| On | Label | Tooltip |
|---|---|---|
| your message | **Edit in new branch** | "Start a branch that keeps everything above this message and lets you rewrite it. This chat stays as it is." |
| your message | **Retry in new branch** | "Start a branch that answers this message again. This chat stays as it is." |
| a reply | **Branch from here** | "Start a branch that continues from this reply. This chat stays as it is." |

- **Click** creates the branch and shows it in this tab, with focus in its composer. **Mod+click** opens it in a new pane beside (`openBeside`) and focuses that pane.
- **While the request is in flight** the button reads "Branching…" and ignores further clicks; the request carries a `clientId`, so a retry can't make two branches. A refusal (400, 409) shows its text in a small inline note under the button, never a modal.
- **Edit in new branch** opens the branch with the composer filled with the original text, from EN's draft key `desk.draft.<branch>`, with the caret at the end. Nothing is sent until you send it. An edit branch you leave without sending stays listed in the tree as "Edited: (not sent)", and isn't a sibling in the switcher until it has a message. Archive it from the tree.
- **A Retry branch has no message of its own,** so `autoTitle` never names it. The UI labels it "Retry: <first 24 characters of the message>", read live from that message (so a redaction blanks it), never stored.
- **When later steps changed files,** all three actions first show a small popover under the button. With no later changes there is no popover.

  ```
  Branch from here
  (•) Keep files as they are now
  ( ) Rewind files to this point          3 files: src/a.ts, src/b.ts, notes.txt
      Files change for main and any other chat in ~/ws-a.
                                                      [Cancel]  [Branch]
  ```

  Enter picks the focused option, and Esc cancels.

### Where a branch starts

In a branch's timeline, one thin divider sits between the inherited messages and the branch's own:

```
──────── ⑂ Branch "dog names" starts here · from main ────────
```

- "main" is a link to the parent, at this point.
- The inherited messages look exactly like the parent's. Their actions work on the thread that stores them (`event.thread`): Redact, approvals already answered, and rewind to an inherited checkpoint, which posts to the branch's own rewind route.

### The sibling switcher, inline

Wherever the current view continues an item that other branches also continue, a switcher sits under the first item after it, right-aligned and muted:

```
                                         ‹  2 / 3  ›
```

- **Groups.** `siblingsAt(threads, view, item)` in `src/branches/tree.ts` (pure) groups the chat's threads by which item follows that point in their views. The original's group comes first, then the others oldest first. A view that ends at the point is a group of its own; then the switcher sits under the point's item itself. `btw` threads and unsent edit branches are never siblings.
- **Stepping.** ‹ and › move to the previous or next group's most recently active thread, in this tab, scrolled so the point stays where it was on screen.
- **Hover** shows each group's branch title.
- **For an edit branch** this sits under your edited message, the familiar ChatGPT and Claude.ai place.

### The branch bar (`chat.header` slot)

The bar shows when the chat has more than one branch:

```
⑂ dog names  ▾        2 of 4 branches
```

The button opens the tree popover. **Alt+B** opens and closes it from anywhere in the pane, the composer included. With one branch the bar is hidden but Alt+B still opens the popover, showing just main and its side questions, so the key always does something.

### The tree popover

The popover is anchored under the branch bar, 440 px wide (the pane's width when narrower), and at most 60% of the pane's height, scrolling inside:

```
Branches of "Pick a pet name"
┌────────────────────────────────────────────────────────────┐
│ Filter branches                                            │
└────────────────────────────────────────────────────────────┘
  main                                         you · 12 min
  ├─ ● dog names       from desk's reply "Here are…"   2 min
  │   └─ shorter ones  from your message "only 4 l…"   1 h
  ├─ Edited: a cat name? from your message (edited)    yesterday
  └─ ◌ write haiku.txt  subtask · working, step 3       now
Side questions (2)                                           ›
Enter open · Mod+Enter beside · F2 rename · Del archive · Esc close
```

- **Rows:** each row is one branch, with three parts:
  - its title, or "New branch";
  - where it came from: "from your message "…"", "from desk's reply "…"" or "from another chat's message", with the first 24 characters;
  - its status: ● replying, ◌ subtask working, ! needs you, otherwise the time it was last active.
- **Order and marks:** children are ordered oldest first, as in pi. The current branch is bold with a filled rail to the root. An archived branch is left out unless the filter is "archived".
- **Keys** (Loom's model):

  | Key | What it does |
  |---|---|
  | ↑ and ↓ | Move between rows. |
  | ← | Fold the row, or go to its parent. |
  | → | Unfold the row, or go to its first child. |
  | Enter | Open in this tab. |
  | Mod+Enter | Open in a new pane beside. |
  | F2 | Rename in place (EL's route; Enter saves, Esc cancels). |
  | Delete | Archive, after an inline "Archive "dog names"? Enter / Esc". You can't archive the root here: archive the chat from the sidebar. |
  | Typing | Fills the filter, which matches titles and origins. Backspace edits it. |
  | Esc | Clears the filter if it has text; otherwise closes the popover and returns focus to the composer. |

  Focus stays on the row list the whole time; the filter only shows what you typed. So Delete always means archive, never "delete a character".
- **Opening** puts focus on the current branch's row, scrolled into view.
- **"Side questions (N)"** counts this tab's thread's open topics and opens the tangent panel.

### Panes and the sidebar

- **Tab label:** "<chat title> ⑂ <branch title>" (just the chat title on the root), truncated in the middle, with the full text as its title.
  - A tab holds one thread. Jumping replaces the tab's thread through a new pure `switchThread(layout, leaf, from, to)` in `panes/layout.ts`.
  - Two branches of one chat can sit side by side in two panes. That's the way to compare them.
- **Keys** (keybinding contributions, `inInputs: true`):

  | Key | What it does |
  |---|---|
  | Alt+B | The tree popover. |
  | Alt+, and Alt+. | Step the switcher at this branch's own fork point (‹ and ›). On the root, the lowest switcher in the view; with none, nothing. |
  | Alt+P | Go to the parent branch, at the fork point. |
  | Alt+/ | Open the tangent panel and focus its input. |
  | Alt+T | Same as `/tree`: open the tree popover, focused. |
  | Alt+F | Same as `/fork` with no text. |

  Keys are matched by `KeyboardEvent.code`, so macOS's Option characters (≤, ≥, π, ÷) aren't typed. ES's Alt+[ and Alt+] still cycle tabs.
- **The sidebar row** stays one per chat (`chat` column), under the chat's title:
  - **The ⑂ count.** A muted `⑂ 3` shows when it has branches. A ▸ unfolds them as indented rows, the same tree up to three levels, with deeper ones flattened.
  - **Running state** in any branch shows on the chat row, naming it: "● dog names replying", or "● 2 branches replying". "! needs you" works the same way and wins over "●".
  - **Clicking the row** opens the chat's last-viewed branch (localStorage `desk.lastBranch.<chat>`, else the root), and the tab label says which. **Clicking the status** is its own target: it opens the branch it names, or the tree popover when it names more than one. So "replying" on the row never leads to a branch that isn't.
  - **btw threads never appear in the sidebar.** Subtasks appear as branches with a ◌ mark.
  - **Archive.** Archiving the root hides the whole chat. EL's archive answers 409 while any of its branches runs.

### The tangent panel

**Placement:**
- Inside the pane, docked to the right: 380 px wide, from under the header to the pane's bottom, beside both the messages and the main composer. The messages and the main composer narrow; neither is covered, and the panel's own input lines up with the main composer.
- In a pane narrower than 760 px, it's a bottom sheet over the messages, above the composer, at most 50% of the height.
- It opens on `/btw`, on `/subtask`, on a chip, on Alt+/, or on "Side questions (N)".
- **It shows one thread's topics:** the `btw` and subtask threads whose `branch.from` is this tab's thread. Switching the tab to another branch shows that branch's topics, or closes the panel when it has none.
- **Focus.** Sending `/btw …` or `/subtask …` from the main composer clears it and leaves focus there, so you keep talking to main while the answer streams beside you. A chip, Alt+/ or "Side questions (N)" moves focus into the panel's input.

```
┌ By the way ─────────────────────────── ‹ 2 of 3 ›  ⋯  × ┐
│ Sees this chat up to 14:02 · no tools · not added to it  │
│                                                          │
│ You  what does seen hold again?                          │
│ desk The content hash of each file the model last read   │
│      or wrote, keyed by real path. edit_file and …       │
│      0.3k new · 52.1k cached · 180 out                   │
│                                                          │
│ ┌──────────────────────────────────────────────────────┐ │
│ │ Ask a follow-up                                      │ │
│ └──────────────────────────────────────────────────────┘ │
│ Copy · Continue as a branch · Run as a subtask · Discard  │
└──────────────────────────────────────────────────────────┘
```

- **Header:**
  - "By the way" for a question, or "Subtask" with its title.
  - "‹ 2 of 3 ›" steps through this thread's open topics, oldest first, so the newest is last. Hidden with one topic.
  - "⋯" holds Discard and "Show discarded (N)".
  - "×" closes.
- **States:**
  - while it waits: EK's thinking line, "Thinking… 3s";
  - while it streams: the live text, with a **Stop** button where the actions are. Stop drops the partial text, as a stopped reply does in any chat (the core stores no partial reply), and shows "Stopped" with **Retry**;
  - done: the usage line. The cached figure is what makes /btw cheap, so it's shown;
  - failed: the error in plain words, with **Retry**, which sends the last question again as a follow-up;
  - cut by a restart: the topic answers again when desk starts, since a side question has no tools and nothing repeats.
- **The input** reads "Ask a follow-up" when a topic is shown and "Ask on the side" when there is none; then Enter starts a new topic, like `/btw`. Typing `/btw …` in it also starts a new topic. It stays usable while the topic answers: a follow-up then waits (queued) for the answer.
- **A subtask topic** shows:
  - its live state: "Working… step 3 · ran 2 commands" (from its timeline), with **Stop**;
  - when it ends: its last reply, **Send result to main**, and **Open** (the branch in this tab; Mod+click beside);
  - its approvals, inline in the panel, as M5a's agent card shows a child's. With the panel closed, its chip, the tree and the sidebar show "! needs you", so an ask is never hidden.
- **Keys while the panel has focus:**

  | Key | What it does |
  |---|---|
  | Esc | While the topic answers, stops it; otherwise closes. Never stops main. |
  | Enter in the input | Sends the follow-up. Shift+Enter is a newline. |

  | Shift+← and Shift+→ | Previous and next topic (as in Claude Code), when focus is outside the input or the input is empty. In an input with text they select text, as always. |

  When focus is in the panel but outside the input (Tab or a click on the answer moves it there):

  | Key | What it does |
  |---|---|
  | c | Copy the answer's raw Markdown. |
  | f | Focus the follow-up input. |
  | b | Continue as a branch. |
  | s | Run as a subtask. |
  | Delete | Discard, after "Discard this side question? Enter / Esc". |

  Focus returns to the main composer on close.
- **Composer.**
  - `/btw` alone reopens the panel on the newest topic, or, with none, shows the hint "Type /btw and a question to ask on the side."
  - `/subtask` alone shows "Type /subtask and a task to run it in a branch beside this chat."
  - **`/tree` and `/fork`** are pi's two, as `command` contributions of the `branches` package (`src/web/packages/branches/slash.ts`), so they are in the palette and in the composer's hint, and are gone when the package is off.
    - `/tree` opens the tree popover with the list focused, so ↑ ↓ ← → and Enter jump to a branch. Unlike Alt+B it only opens, never closes.
    - `/fork` posts the branch route with `how: "after"` at the chat's last message or reply: "Branch from here" on the last item, keeping files as they are. `/fork some words` then sends the words as the new branch's first message; the branch opens either way. Both requests keep their `clientId` after a failure, so sending again makes one branch and one message. Nothing to fork says "Send a message first, then /fork branches from it."
    - Alt+T and Alt+F run them, and both are rebindable like every key.
  - The composer's hint gains a line while you type a slash: "/btw asks on the side · /subtask works on the side".

**Chips in the main timeline.** Each topic shows as one muted line at its fork point. These are display only, rendered from btw and subtask threads whose `branch.from` is this thread and whose `after` is this item:

```
                     ↳ By the way: what does seen hold again? · answered
                     ↳ Subtask: write haiku.txt · done · result sent
```

The status after the last dot is one of: "answering", "answered", "stopped", "failed" for a question; "working", "! needs you", "done", "result sent", "stopped", "failed" for a subtask. The text before it is the topic's title, so a redacted question shows "[redacted]". Clicking one opens the panel on that topic. They come back after a reload at their place in time, folded, because their data is the btw threads themselves. A discarded topic has no chip, and a promoted one reads "↳ By the way: … · continued as branch "<title>"".

## How this relates to other features

- **Child chats (`start_chat`, child-chats.md; M5a subagents and subchats #29).**
  - These are new conversations: a child sees only the task its parent wrote, and a subchat starts from its orchestrator's first message. A branch continues the *same* conversation.
  - All three fold under their chat in the sidebar. Branches show ⑂, subchats and agents ↳.
  - Children of a parent made before the fork stay the parent's: a follow-up to one from a branch (`start_chat {chat}`) is refused with "That chat belongs to another branch of this chat; start a new one."; a child the branch started itself is the branch's own, and a chat the parent never started with "This chat didn't start chat <id>.". Resuming would append to a thread both branches' histories point at.
  - A branch starts its own children, with its own budgets and executions. The family, for the rewind's one-writer rule, is every thread with the same `root`.
  - Name clash: M5a's skill `context: fork` means "a child with a fresh context". Its docs line gains: "not a branch; see branches.md".
- **Chats talking to chats.**
  - A branch is a `chat` thread. It can message and be messaged, and `list_chats` shows it as "<chat title> › <branch title>".
  - Pairs and mute aren't inherited, so a branch of a paired chat asks again across a boundary, which is the safe default. A btw thread is never a peer.
  - "Send result to main" is a peer message.
- **File claims.** These work per thread, so two branches writing one file coordinate like two chats. That is the main protection for option A.
- **Workspace change.** The branch's folder is its parent's at the fork point (see "A branch's files"). `sinceWorkspaceChange` and `currentWorkspace` work on the view.
- **Ultracode and tool changes.** `tools.changed` and the `run_workflow` rule are inherited, so a branch of an ultracode-on chat is on too.
- **Cloud (cloud.md).**
  - A branch's home is its parent's home: a branch can only be made where the parent's events are.
  - FP's "Continue here" should write this same `thread.created.branch` (`how: "after"`) rather than its own parent field, so desk has one fork mechanism.
  - FA orders each thread by `(epoch, originSeq)` instead of cursor. The view then orders its inherited part before its own, and FJ's `event.redaction.applied` follows the same inclusion rule as `event.redacted`.
  - Sync must send a branch's ancestors before the branch, which causal sync already does.
- **O18 (a per-thread live subscription, if ever built).** A pane showing a branch would have to subscribe to its ancestors too. Recorded here so that design doesn't miss it.

## Redaction across branches

- **An inherited event is stored once.** Redacting it, from any branch, rewrites that one row (T is unchanged), so every branch that inherits it shows and sends "[redacted]". You can't redact an event in only one branch: that would need a per-branch override of history, pi's `context_edit` (open question 4).
- **The dialog says so.** When `GET /api/threads/:id/shared?event=` lists more than one thread (archived ones and side questions included, since they hold it too), the dialog adds: "This is shared by 3 branches of this chat ("main", "dog names", "shorter ones"). Redacting it blanks it in all of them."
- **Thinking is dropped in every branch.** The `event.redacted` sits in the thread that stores the target, and `forkPrefix` step 5 brings it into every view that kept the target. Each branch's builder then drops the thinking of its own replies stored before the redaction (M3's rule; cursors are global per machine).
- **The redact route** answers 409 while the target's thread *or any thread whose view holds it* runs, `btw` threads included: "Stop the replies in this chat's branches before redacting." A reply streaming in any of them was asked with the old text, and its thinking, stored after the redaction, would keep it. The check and the write happen with no `await` between them, so no branch can start in the gap.
- **Caches.** The thread cache drops every dependent view on `event.redacted`, and the browser store drops its memoised views of that chat.
- **BI's "everywhere under this root"** follows branch links too: every thread with the same `chat`, btw and subtask threads included.
- **A /btw question is its own `msg.user`,** in its own thread, and redacts like any message. Its title is an `auto` rename, so the same redaction blanks its chip, its tree row and its panel header (see "What one fork writes").
- **Nothing else holds a copy.** Tree origins ("from your message "…""), Retry labels and chips are read live from the events they quote, and the projection stores only ids (`branch_from`, `branch_after`). An unsent Edit draft lives only in the browser's localStorage; the redaction dialog's "Redact" also clears `desk.draft.<branch>` for every unsent edit branch forked at that message.
- **Inherited actions post to the storing thread.** The redact route reads the target from `threadEvents` of the thread in the URL, so the UI posts to `event.thread`, never to the branch it renders.

## Invariants

| Invariant | How it holds |
|---|---|
| 1. The log is the truth | A branch is a `thread.created`. The tree is projection columns rebuilt from it. A btw is a thread of events. What's open in a pane and which branch the sidebar opens are view state, like today's layout. |
| 2. Append-only | Nothing earlier is touched, in the parent or anywhere else. A branch copies pinned settings, not history. Its system prompt and tools are fixed in its own `thread.created`. A rewind for a branch is an ordinary appended rewind in the parent. |
| 3. Pure builder; N a prefix of N+1 | `request.ts` doesn't change. `branchView` is a pure function of events, and its inherited part is fixed at `through`. Tests check that a branch's first request equals the parent's real request at that point plus what's new, and that the prefix property holds along every branch. Redaction is M3's exception, unchanged. |
| 4. One owner for reply state | Every branch and btw is a thread to reply.ts. A btw beside a running reply is two threads, not two states of one. A view never carries an open execution (`forkPrefix` step 4), and the UI takes running state, live text and Stop from the tab's own thread id, so a reply can't show in a branch it doesn't belong to. A rewind holds every thread of the chat in its folder, so no second writer starts mid-restore. |
| 5. No cost growing with history on the request path | A step reads the cached view. The inherited part is built once per branch. The sidebar's tree is one projection query. Forking reads the parent's view once, in a POST, off the request path. |
| 6. Security | Every route is guarded and validates its body. Titles, snippets, questions and answers render as text. A btw runs no tool and asks for nothing. Only owner routes create branches: no tool can fork, and peer messages can't. A subtask's result reaches the main model only through `read_message`. The caps are owner settings that no tool can raise. |

**Turning it off.** The view (TA) is core, because it decides what the model is sent. The UI is two packages, `branches` and `tangents`. With both off, branch threads still reply correctly and open as ordinary threads; nothing is lost, and turning them back on brings the tree back, since it is rebuilt from `thread.created.branch`.

## Packages

Each commit holds at most 150 lines of code and 150 of tests, with tests and typecheck green.

### TA: branches in the core (5 commits)

- **TA1: the view.** Types (additive; reported in the commit body). `src/branches/view.ts`: `INHERITED`, the `branchInherits` list, `forkPrefix`, `branchView`, `forkPoint` and `lastCompleteItem`.
  - Tests are run on a corpus of threads the fake model produces: a steer mid-stream, a queued message, a multi-tool step, a stopped, a failed and a refused reply, a note, an effort and a model change, a released peer message, a redaction, and (if WA has merged) a move.
    - **Equality:** for every request the parent sent, a branch forked at that request's last item and read event gives exactly that request's bytes from `buildRequest`.
    - **Continuation:** a branch forked after a reply and sent text T gives the parent's next request when the parent's next message was T.
    - `forkPoint` refuses an open step and a queued message still waiting.
    - Edit on a steer and Retry on a queued message keep `after` (the `through` rule), and the branch's first request is the matching prefix of the parent's.
    - A dropped later reply leaves no `tool.started`, ask or `checkpoint.created` behind.
    - Nothing open is inherited: no `execution.started` without its end, no unanswered ask.
    - Peer and claim events aren't inherited, and an unknown type isn't either.
- **TA2: the projection.** The migration, `project()`, `listThreads` and `ThreadSummary`.
  - Tests: the columns for a root, a branch and a branch of a branch; the rebuild matches.
- **TA3: the loop reads views.**
  - First, the pure move of `runCall` and `checkpoint` into `calls.ts`.
  - Then `viewOf` with dependents in `thread-cache.ts`; reply.ts and asks.ts on `viewOf`; the builder version, if M7 has landed.
  - Tests: a branch and its parent reply at the same time; a branch's edit of a file the parent read is refused until it reads it; an inherited "Always" applies; a restart mid-branch-reply cuts and continues the branch only; the prefix property across five steps of a branch; a cached view is rebuilt after a redaction in its parent, also when the parent's own events had left the cache; two threads snapshotting one folder at once both get a checkpoint (and the per-folder queue, if one was needed).
- **TA4: the fork route.** `src/http/branches.ts` (`branch` and `shared`), the spread line, and the files note.
  - "rewind" goes through the rewind code. If it's still inline in routes.ts, a pure move into `src/checkpoints/rewind.ts` comes first, as its own commit inside TA4.
  - Tests: each status; the three kinds of fork write the right events; Retry starts a reply; Edit returns the draft and starts nothing; rewind writes `checkpoint.restored.forBranch` and the variant note to the parent, and the 412 path; depth 17 is refused; a child thread gets 409; a repeated `clientId` returns the same branch; a rewind fork gets 409 while a sibling in that folder runs.
- **TA5: redaction and rewind across branches.**
  - `findCheckpoint` on the view, the rewind confirm's "shared with" data, the redact route's 409 for running branches, and the `shared` listing.
  - If BI has merged, `redact-tree` follows `chat`.
  - The rewind route holds every thread of the chat in the rewound folder.
  - Tests: a secret in the parent redacted from a branch is absent from both threads' next requests, and each drops its own stale thinking; the 409 while a sibling or a btw holding it runs; rewinding to an inherited checkpoint from a branch; a sibling can't start a step while a rewind of main restores files.

### TB: branches in the UI (3 commits, after TA)

- **TB1: the view in the chat.**
  - `useView(store, thread)` in `web/store.ts`, memoised per chat.
  - Chat renders the view, with the divider; inherited actions post to `event.thread`.
  - The three `event.action` entries and the files popover.
  - The new `branches` web package.
  - Tests: a branch renders its parent's messages once, then the divider; Edit opens with the draft; the popover appears only when later steps changed files; a title with `<b>` renders as text; while the parent streams after the fork point, the branch's tab shows no live text and no Stop.
- **TB2: the switcher, the bar and the tree.** `src/branches/tree.ts` (`siblingsAt`, `treeOf`), the switcher, the branch bar and the popover, with its keys.
  - Tests: three siblings step in order and keep the scroll point; ↑/↓/←/→/Enter/F2/Delete/Esc in the popover; the filter.
- **TB3: panes and the sidebar.** `switchThread`, tab labels, Alt+B, Alt+, / Alt+. and Alt+P, the sidebar's grouping, ⑂ count, bubbling and last-viewed branch, and archive hiding a chat.
  - Tests: a jump replaces the tab's thread; two branches open side by side; the sidebar shows one row per chat, never a btw; a running branch marks its chat by name, and clicking the mark opens that branch.

### TC: tangents in the core (2 commits, after TA)

- **TC1: /btw.**
  - The `btw` route, with the note and question; `src/branches/btw.ts` (`refuseCalls`); the 3-step cap in reply.ts; the 2-at-once limit.
  - The messages route accepts btw follow-ups; `seam.ts` refuses btw as a target and leaves it out of `list_chats`; archive works on btw.
  - Tests:
    - the main thread's events are unchanged by a btw, byte for byte;
    - the btw request equals the main request through the last complete step, plus the question and the note, with identical `tools` and no `tool_choice`;
    - a btw while the main reply runs a tool forks before that step;
    - a tool call is refused with no `perm.asked`, no checkpoint and nothing run;
    - the 3-step end, and the third concurrent btw gets 409;
    - `list_chats` never shows a btw;
    - a repeated `clientId` returns the same topic, and redacting the question blanks the topic's title.
- **TC2: promote and subtasks.** The `promote`, `subtask` and `send-result` routes.
  - Tests: promote forks after the topic, writes the note and archives the btw; the new branch's tool calls run; a subtask runs without a tab and edits a file under claims; send-result delivers a `peer.pending` to `branch.from` that it takes in when free, and that `read_message` returns; 409 while the subtask runs, and "Already sent" on a second click; promote gets 409 while the topic answers; `subtask: true` writes both notes.

### TD: tangents in the UI (2 commits, after TC and TB1)

- **TD1: the commands and the panel.**
  - `/btw` and `/subtask` as `command` contributions with `slash`. These need WC2's `slash` field and `contributionsOf`; if WC2 hasn't merged, TD1 builds them as WC2 specifies, and WC2 then reuses them.
  - The panel, docked and as a sheet, with its states, follow-up input and actions.
  - Tests: `/btw x` posts to the btw route and never to messages; the panel streams, stops, retries and copies; after sending, the main composer is empty and keeps focus; Esc in the panel stops the topic and never main; a follow-up sent while answering is queued; it's a sheet at 600 px.
- **TD2: chips, keys and subtask topics.** Chips in the timeline, the panel's keys and Alt+/, subtask rows with approvals inline, Send result and Open.
  - Tests: a chip opens its topic; after a reload the chips are back and the panel is closed; Shift+←/→ step topics only when the input is empty or unfocused; c/f/b/s/Delete never fire while typing; a subtask's ask renders in the panel and posts to the subtask's route.

### TE: docs and acceptance (docs only, after TA to TD)

- Add G220 to G234 to `docs/uat/golden-path.md`.
- **One-line pointers:**
  - m5a.md: subagents and subchats aren't branches; `context: fork` isn't a branch; `resume` across branches is refused.
  - chats.md: branches are chats; btw isn't.
  - m3.md: rewind and redaction across branches.
  - workspace-change.md: a branch's starting folder.
  - cloud.md FP: use `thread.created.branch`.
- Run the flows, log them in `docs/uat/runs.md`, write the as-built notes here, and run `show-docs`.

## Build order and file ownership

**Wave 8, after wave 7's UAT.** TA changes what feeds the request builder, so it should land on a main whose other flows have just been checked, and it needs its own real-model run. It also edits files that wave 6b (WA to WD) owns: `reply.ts`, `asks.ts`, `routes.ts`, `types.ts`, `store/events.ts`, `web/store.ts` and the composer.

**Needs merged first:** EE (packages), EL (archive, rename, `threads.ts`), EN (drafts), ES (keybinding slot), EK (thinking line), EP (rebuild test), AB and AC (peers), and WA to WC.

| Order | Package | Owns (edits) |
|---|---|---|
| 1 | TA | `src/types.ts`, new `src/branches/{view,tree}.ts`, `src/loop/thread-cache.ts`, `src/loop/reply.ts`, `src/loop/calls.ts`, `src/loop/asks.ts`, `src/store/events.ts`, new `src/http/branches.ts`, `src/http/routes.ts`, new `src/checkpoints/rewind.ts` if moved, `src/checkpoints/git.ts` only if snapshots need the per-folder queue; new `test/branches/*`, `test/loop/branches.test.ts`, `test/http/branches.test.ts`, `test/store/rebuild.test.ts` |
| 2, parallel | TB | new `src/web/packages/branches/*`, `src/web/packages/index.ts`, `src/web/store.ts`, `chat-view/chat.tsx`, `panes/layout.ts`, `panes/shell.tsx`, `threads/sidebar.tsx`, `safety/rewind.tsx`, `safety/redact.tsx`; new `test/web/branches-*.test.tsx`, `test/web/panes-layout.test.ts` |
| 2, parallel | TC | new `src/branches/btw.ts`, `src/http/branches.ts` (new handlers), `src/loop/reply.ts` (`refuseCalls` call and step cap), `src/peers/seam.ts`, `src/http/routes.ts` (messages route exception); new `test/branches/btw.test.ts`, `test/http/btw.test.ts`, `test/peers/btw.test.ts` |
| 3 | TD | new `src/web/packages/tangents/*`, `chat-view/composer.tsx`, `src/web/slots.tsx` (only if WC2 hasn't merged), `src/web/packages/index.ts`; new `test/web/tangents-*.test.tsx` |
| 4 | TE | `docs/uat/*`, `docs/spec/{m3,m5a,chats,workspace-change,cloud,branches}.md` |

TB and TC share no file, and TC's edits to `branches.ts`, `reply.ts` and `routes.ts` come after TA merges. Cherry-pick order: TA, TC, TB, TD, TE.

No guard-rail file is edited. The routes live in `src/http/branches.ts`, spread inside `createRoutes`; a btw's refusals happen in the reply loop, not in `src/permissions/`; and `serve.ts` doesn't change. If O11 lands first, `routes.ts` and `asks.ts` become guard rails, and TA3, TA4 and TC1 must name them for the owner.

## Golden paths

Scratch setup: `~/ws-a` holding `notes.txt` with "v1".

| Id | Do | Expect |
|---|---|---|
| G220 | In a chat in `~/ws-a`: "Suggest three cat names." Then **Branch from here** on the reply, and in the branch: "Make them dog names." | The tab reads "Suggest three cat names ⑂ Make them dog names" and the divider says the branch starts there, from main. The answer gives dog names. `‹ 2 / 2 ›` under the branch's first message steps back to main, which is unchanged. The branch's first usage line shows cached tokens. |
| G221 | **Edit in new branch** on your first message. Change it to "Suggest three fish names." and send. | The composer opens filled with the original text. The reply is about fish. `‹ 2 / 2 ›` sits under the edited message. Alt+, shows the original "cat" message and its reply. |
| G222 | **Retry in new branch** on a message. | A new answer starts at once in a new branch, and the switcher shows both answers as siblings. |
| G223 | Make a branch of a branch, so the chat has four threads. Press Alt+B and use ↑ ↓ ← →. Press Enter on one, Mod+Enter on another, F2 to rename one, then Esc. | The tree shows the nesting, with the current branch bold. Enter switches this tab, Mod+Enter opens a pane beside, and rename shows in the tab and the sidebar. Esc returns the caret to the composer. |
| G224 | Look at the sidebar, unfold the chat, start a reply in a branch, then reload the page and click the chat. | One row for the chat, with `⑂ 3`. The unfolded rows nest. The chat row shows "● <branch title> replying" while the branch runs, and clicking that mark opens the branch. After the reload the click opens the last-viewed branch, and the tab label says which. |
| G225 | In main: "Write v2 into notes.txt" (allowed). Then **Branch from here** on the reply *before* that step, with **Keep files**, and ask "What's in notes.txt?". Then branch again from there with **Rewind files to this point**. | Keep: the branch reads and reports "v2", with no API error. Rewind: the popover lists `notes.txt`, and afterwards the file says "v1". Main's timeline shows "Files rewound for branch …" with undo, and main's next edit of `notes.txt` first re-reads it. |
| G226 | In main, run `echo sk-test-789`. Branch from after it. In the branch, redact the command's output. Then ask in both: "What did that print?" | The dialog says the output is shared by 2 branches. Both show "[redacted]", neither reply can quote the secret, and both keep working. |
| G227 | Ask main for `sleep 20 && echo done`. While it runs, type `/btw what command is running?` and press Enter. Afterwards, ask main: "What did I ask you on the side?" | The panel docks on the right and answers while main keeps running, and main is never stopped or steered. `/api/log` shows main's thread gained no event from the side question. Esc in the panel while main still runs closes the panel and leaves main running. Main doesn't know about the side question. |
| G228 | `/btw list the files in this folder` | The answer says it can't run tools here, or answers from the history. The topic shows a refused `list_files` step. No approval card appears, and nothing changes on disk. |
| G229 | Ask two `/btw` questions and a follow-up on the first. Use Shift+← and Shift+→, `c`, then × to close. Click a chip. Reload. | The follow-up answers in the same topic. The topics step "1 of 2" and "2 of 2", and `c` copies the Markdown. Both chips show at their places. After the reload the chips are back, folded, and a click reopens the topic. Redacting the first question turns its chip and panel title into "[redacted]". |
| G230 | In a topic, **Continue as a branch** with "Now create btw.txt with that answer". | A branch opens in the tab, its model creates `btw.txt`, and main is unchanged. The chip reads "continued as branch …", and the topic leaves the panel. |
| G231 | `/subtask write a haiku into haiku.txt`, and keep chatting in main meanwhile. When it's done, **Send result to main**. | The panel shows "Working… step N", then the haiku. `haiku.txt` exists. When main is free, a message "from chat "write a haiku…"" arrives and main reads it with `read_message`. No tab opened on its own. While it worked, Rewind on main answered "Stop the replies in this chat's branches that work in ~/ws-a first." |
| G232 | Start a reply in a branch and a `/btw`, then `kill -9` desk and start it again. | The branch's execution shows cut and continues as M2 resumes do. The side question answers again. Main is untouched, and nothing runs twice. |
| G233 | (With WA merged.) Branch main, then move main to `~/ws-b`. From another chat: "list the chats you can reach". | The branch still works in `~/ws-a`, its header says so, and `pwd` there prints `~/ws-a`. `list_chats` shows "<chat> › <branch>" entries and no btw topics. |
| G234 | Narrow a pane to 600 px and use `/btw`, then Alt+B. | The panel is a bottom sheet over the messages and the tree popover fills the pane width. Every key above still works. |

## As built, from TE's run

TE ran G220 to G234 on 2026-12-17 on its own dev desk with the fake model and a scratch preload that scripts tool calls (owner decision 7: no real-model spend), driving the page in Chrome. `docs/uat/runs.md` has one line per flow. The real-model run (cache reads on a branch's first request and on a `/btw`, and the model choosing its own tools) is still to do in EY.

**Bugs the run found, each fixed with a test:**
- **The sidebar row of a branched chat lost its title.** `.sidebar button` (width 100%) beat the branch mark's own rule, and the running-status link did the same. The mark is sized to its text and the status sits on its own line under the title (`branches.css`).
- **The divider said `Branch "New thread" starts here`** for a branch with no message yet, while its tab and the tree said "Retry: …" or "New branch". It now uses the same label (`useBranchLabel`).
- **An inherited step read "Working…" for good.** A branch inherits a step but, by `forkPrefix` rule 4, not its execution's start or end, and the timeline read "running" from a missing end. Only an execution whose start the view holds can be running.
- **The parent's rewind notice didn't name the branch.** It now reads `Files rewound for branch "<title>"; 1 file was restored: …`.
- **A `/btw` question couldn't be redacted** (no tab of its own, no action in the panel). The panel now shows the message actions under each of your questions, without the branch buttons.
- **`list_chats` gave bare branch titles.** It now reads "<chat title> › <branch title>", in `list_chats` only, and the chat's part shows only where the chat itself is listed (or is the caller). Elsewhere, the sender title, claim refusals and `read_message` keep the bare branch title. The chat's part is cut at 40 characters, apart from the branch's own name.

**Where the build differs from this spec, and the build is kept:**
- **No undo on the rewind notice.** The spec said "with M3's undo"; M3's UI has no undo button, only the rewind of the step. The route can find a `checkpoint.restored` (`findCheckpoint`), so a button is a small later package. The Branch form no longer says "You can undo it" until one exists.
- **The panel doesn't show a refused tool step.** G228's "refused step" lives in the log (`tool.ended` with status error and the refusal text); the panel shows the question and the answer.
- **`c` copies the topic's answer text.** Not the whole topic as Markdown.
- **The tree popover is at most 440 px wide** (`min(440px, 100% - 24px)`), not the whole pane's width, in a narrow pane.
- **Esc from the tree goes to the side panel's follow-up box** when a panel is open, otherwise to the composer.
- **The tab label keeps both ends of a long one** ("Suggest three cat n…Make them dog names."); the full label is in its tooltip and accessible name.
- **A Retry branch's tab reads "Retry: <24 characters>"** and is renamed by the first message sent in it.
- **A rewind refused during a subtask names the full folder path**, not `~/ws-a`.
- **An unsent Edit draft lives in `sessionStorage` (EN's store).** The redaction dialog clears it in the tab that redacts; a draft in another open tab stays until that tab closes (plan, section 3, item 17).
- **The first "Branch from here" after a file write can take seconds** on a busy machine: the form's file list (`/checkpoints/:id/changes`) stages and diffs the folder, and once it ran past Bun's 10 s request timeout under a loaded Mac ("Failed to fetch" under the message). Not changed. The cost is not paid once per folder: `changedSince` stages everything and diffs through several sandboxed git calls on every call, and `GET /api/threads/:id/checkpoints/:id/changes` measured 198 to 258 ms each time on a quiet desk, so every Branch click and every Rewind confirm pays it. The cut came from Bun's default 10 s `idleTimeout`, which `serve.ts` (a guard-rail file) doesn't set. **Open bug for the owner:** raise the timeout in `serve.ts`, or make the route answer sooner.

**Left alone:** `test/web/branches-scroll.test.tsx` ("the next thread's switcher is scrolled back…") fails on main (2026-12-17) and on this branch alike; stepping the switcher kept the parting point in place in Chrome. It belongs to TB.

## Done means

- TA, TC, TB and TD are merged one at a time, with the full suite (`bun test --timeout 20000`) and typecheck green after each.
- TA1's equality and continuation tests pass over the whole fake-model corpus.
- The opt-in real-model test (`DESK_REAL_MODEL_TEST=1`) passes, with `prefix_mismatch_behavior: "error"`:
  - it gains a branch, a /btw and a redaction across branches;
  - it asserts `cacheRead > 0` on a branch's first request and on a /btw made within 5 minutes of the parent's last request.
- G220 to G234 pass in Chrome with the real model, logged in `docs/uat/runs.md`.
- TE's pointers and as-built notes are written, and `show-docs` has run so the "Desk docs" artifact shows this spec.

## Open questions

| # | Question | Recommendation |
|---|---|---|
| 1 | A tree inside one thread (pi) or a thread per branch? | A thread per branch, built as a view. It keeps invariants 3 and 4 as they are, gives branches panes, claims and running side by side for free, and copies no history. |
| 2 | Does forking fork the files? | Shared folder by default, "Rewind files to this point" as an explicit choice, and a worktree per branch once M7 exists. Not a plain folder copy: it would miss ignored folders and needs a merge-back anyway. |
| 3 | Which branch does clicking a chat open? | The last one you viewed, kept per browser, with the tab label naming it. pi lands on the last write and ChatGPT on a saved leaf; "last viewed" is what you were doing. |
| 4 | Redact in one branch only? | No. One stored event, one redaction. A per-branch override (pi's `context_edit`) adds a second kind of history edit, which invariant 2 resists. |
| 5 | Should a subtask's result go back to main on its own (Claude Code)? | Not by default: Send result is one click, and main's history grows only when you say so. A per-subtask "send when done" checkbox can come later. |
| 6 | What does a branch inherit? | The conversation, including "Always" answers, model, effort and folder. Not pairs, mute or claims: those are approvals about chats, and a branch is a new chat. |
| 7 | Can the model fork, or ask its own /btw? | No tool for it now. Forking is the owner's way of steering, and a model that forks itself multiplies cost. M5a's `agent` covers delegation. |
| 8 | Should a btw follow-up see the main thread's later progress? | No. A topic is fixed at its start, which keeps its cache and its meaning stable. A new `/btw` sees the current point. |
| 9 | Answer /btw with a cheaper model? | No by default. Another model can't read this cache, so it reads the whole conversation at full price, usually costing more. A setting can allow it later. |
| 10 | Merge branches? | No. Results come back as messages (Send result) and code through M7's worktree review. A conversation merge has no sound meaning for the API's history. |
| 11 | Labels or bookmarks on messages (pi's `label`)? | Later. Branch titles cover the common need. |
| 12 | Delete a branch? | Archive only, as O20 says for threads. |
| 13 | Limits | 16 forks deep, 2 side questions answering at once per chat, 3 steps per side question, as defaults the owner can change (see "Limits are the owner's"). No cap on how many branches a chat has. |
| 14 | Summarise the abandoned path when switching (pi's `branch_summary`)? | No. Switching is navigation, not a change to any branch. |
| 15 | Golden-path ids | G220 to G234, since G170 to G207 are taken (G194 to G207 by hosted.md). |
| 16 | Wave | Wave 8, after wave 7's UAT, because TA changes what feeds the builder and owns hot files of wave 6b. |

## Review log

### 2026-12-16: adversarial review against CLAUDE.md and the principles

Checked against the invariants, the principles (including "Guard rails are defaults, not limits") and the code on main: `request.ts`, `reply.ts`, `thread-cache.ts`, `redact.ts`, `routes.ts` (redact, rewind, `autoTitle`), `peers/seam.ts` and `web/store.ts`. Each finding below was fixed in the spec above.

**Prefix rule (invariant 3)**
1. *`through` could cut before `after`.* Log order and conversation order differ for steers and queued messages. "Edit" on a steer or "Retry" on a queued message read up to a point where the kept item wasn't yet placed, so step 3 dropped it and the branch's request matched nothing the parent sent. Fixed: `through` is moved later to cover every kept item, and a queued message still waiting can't be forked. TA1 tests both.
2. *Dropped steps left debris.* Step 3 dropped later items but kept their `tool.started`, asks and `checkpoint.created`, so a branch showed tool cards with no reply and offered rewinds outside its history. Fixed in step 3.
3. *Order description.* "B's `thread.created` first" contradicted "sorted by cursor". Fixed: sorted by cursor; nothing reads its position.
4. *Branch from here on a tool step* leaves a view that ends with unanswered results and nothing running. That's legal (your message joins the results), but it wasn't said, and peers' `takeMessage` treats it as busy. Now stated.

**History and redaction (invariants 1, 2; M3 rule 4)**

5. *A /btw title leaked a redacted question.* The btw's `thread.created.title` copied the question, and redaction blanks only `auto` renames, so the chip, tree, panel and projection kept the secret. Fixed: every branch starts under the default title and `autoTitle` names it, as `auto`, in the message's own transaction.
6. *Cached views could keep unredacted data.* `thread-cache`'s handler returns early when the redacted thread's own events aren't cached, so a branch's cached view of them would never be dropped. Fixed: the dependents check runs first, and views count toward the LRU.
7. *Copies outside the log.* Retry labels, tree origins and chips are now read live, never stored; an unsent Edit draft is cleared when its source message is redacted.
8. *Redaction 409 scope.* It now names `btw` threads and archived branches explicitly, and the check and write have no `await` between them.

**Two writers on one folder**

9. *A rewind held only its own thread* while restoring files asynchronously, so a sibling branch or subtask in the same folder could start a step mid-restore. Fixed: every rewind on any thread of a chat, and the fork route's "rewind", answers 409 while another thread of the chat in that folder runs, and holds them all until its note is stored. Other chats in the folder are M3's existing gap, recorded, not widened.
10. *Concurrent checkpoints* into one shadow repo become routine (main plus a subtask). Not verified either way in `git.ts`; TA3 must check, and queue per folder if they can collide.
11. *Promote and Discard while a topic answers.* Promote now answers 409; Discard stops the topic first (EL's archive refuses a running thread).

**Which thread a running reply belongs to (invariant 4)**

12. *Esc.* ES binds Esc to Stop main with `inInputs: true`. Esc in the tangent panel or the tree popover would have stopped main. Fixed: their Esc wins, and never stops main.
13. *Live state by thread id.* Running state, `live.text`, Stop and Esc in a pane now go by the tab's own thread, never `event.thread` of what it renders. TB1 tests it.
14. *Sidebar "● 1 replying"* opened the last-viewed branch, which may not be the running one. It now names the branch, and the mark is its own click target.
15. *"Main" for Send result* was ambiguous for a subtask of a branch. It is `branch.from`, and the button names it. Delivery is `approved: true` (the click is the owner's), with `call: result-<executionId>` so a double click sends once.

**Duplicates and limits**

16. *A retried POST made two branches or topics.* All creating routes take a `clientId`, stored in `thread.created.branch`, and return the earlier thread.
17. *Caps were fixed numbers.* Depth 16, 2 at once and 3 steps are now owner settings with those defaults, shown when raised, never writable by a tool (principle 6).

**UI crispness**

18. *False promise.* "Esc stops and keeps the text": the core stores no partial reply, so the text goes. The panel now says "Stopped" with Retry.
19. *The panel's input* was ambiguous between a follow-up and a new topic. It's now "Ask a follow-up" or "Ask on the side", and a follow-up sent while answering is queued, not a steer.
20. *Shift+←/→ in the input* would have stolen text selection, and the single-letter keys sat in a table that could fire while typing. Split: arrows only when the input is empty or unfocused; letters only outside the input.
21. *Topic scope.* The panel showed "the chat's" topics while chips were per thread. Now both are per thread (`branch.from`).
22. *Focus.* After `/btw`, the main composer clears and keeps focus; chips and Alt+/ focus the panel. A fork focuses the new branch's composer, shows "Branching…" while in flight, and shows refusals inline.
23. *Discarded topics* were "listed in the sidebar's Archived", but btw threads never appear in the sidebar. They are under the panel's "⋯ › Show discarded".
24. *Popover keys.* Delete could mean "delete a character" in the filter; focus now stays on the rows, Backspace edits the filter, Esc clears it first. Alt+B works with one branch; Alt+, and Alt+. on the root step the lowest switcher.
25. *The switcher* didn't say what happens when a view ends at the fork point, or whether btw and unsent edits count. Now it does.
26. *Edit had no files popover,* though later steps may have changed files just the same. All three actions show it.
27. *Chip states* are listed, including "! needs you", so a subtask's approval is never hidden when the panel is closed.
28. *Golden-path ids collided* with hosted.md (G194 to G207). Renumbered to G220 to G234; G224, G227, G229 and G231 gained checks for findings 9, 12, 5 and 14.

**Checked and found sound:** a branch copies pinned `system` and `tools` and inherits model, effort and workspace changes, so the first request is the parent's bytes; notes and effort messages are placed by cursor, which is global per machine; stale thinking is dropped per branch because each view carries the redaction; a btw keeps `tools` and sends no `tool_choice`, so the cache holds; no route a model can reach creates a branch; nothing is written to a parent except a rewind the owner chose and a redaction.

**Not settled here:** the cloud ordering (FA, FJ) was read but not re-derived; `reply.ts` is at 478 lines and TA3's split must land before its changes; `read_message` can't re-read an inherited peer message from a branch (stated, not changed).
