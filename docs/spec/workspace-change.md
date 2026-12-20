# Changing a thread's workspace

The owner, 2026-12-16: "i also want a thread/chat to be able to change its workspace based on the user's command."

Today a thread's workspace is fixed at `thread.created`. This spec lets it change, mid-thread, without breaking the event log, the request prefix, the sandbox, permissions, file claims or rewind:

- **The owner changes it directly,** from a folder picker in the chat header or by typing `/workspace <folder>` in the composer. It applies at once.
- **The model can propose a change** with a `change_workspace` tool. Every proposal shows an approval card with no "Always": a model moving itself out of its sandbox is an escape, so it never happens without a click.

Status: WA0, WA, WB and WC are built and merged; WD ran G169 to G179 on the fake model, G172 failing on WD-1 (see "As built, from WD's run" near the end). Revised after an adversarial review (see "Review log" at the end). Package letters run from **WA** to **WD**. Golden paths run from **G169** to **G179**: the requested G140 onward is taken by cloud.md (G140 to G154), and EJ holds G160 to G168.

Read first: `docs/principles.md`, `CLAUDE.md` (the invariants), `docs/spec/m3.md` (the sandbox, permissions, checkpoints, operator notes as built by Q), `docs/spec/chats.md` (the boundary, pairs and file claims), `docs/spec/tonight.md` (waves and file ownership), and on main `src/types.ts`, `src/http/routes.ts`, `src/loop/reply.ts`, `src/loop/asks.ts`, `src/peers/seam.ts`, `src/peers/claims.ts`.

## The design in one paragraph

A change is one event, `thread.workspace_changed`, appended with everything that follows from it in a single transaction: releasing the chat's file claims in the old folder, withdrawing messages from other chats that were waiting for it, and, when the owner made the change, an operator note. The `threads` projection gains a `workspace` column, and the reply loop reads it before every step, so a change takes effect at the next step and never under a running call. The model learns about a change from fixed desk text: the note for the owner's change, the tool result for its own. Nothing earlier in the log changes, and the request builder doesn't change at all.

The stored folder is a real path checked once, but the disk can change after the check. So every step, every file tool call and every command also checks that the stored folder is still its own real path (see "A folder that became a link"). That check closes a hole that exists today for nested workspaces, and moves would make nested workspaces common.

## The event

```ts
// The thread works in another folder from here on. by "model": the owner
// approved the model's change_workspace call (callId). Both paths are real paths.
"thread.workspace_changed": { workspace: string; previous: string; by: "owner" | "model"; callId?: string };
```

- **Additive fields elsewhere:**
  - `checkpoint.created` and `checkpoint.restored` gain `workspace?: string`, the folder the snapshot is of. When it's absent (older events), the folder is `thread.created.workspace`, since no thread could move before this spec.
  - `ThreadSummary` gains `workspace?: string`.
  - `ToolCtx` gains `moveWorkspace?: (folder: string) => string | undefined` (package WB).
  - `PeerPending` and `PeerStart` gain `originWorkspace?: string`: the folder the chain's first sender worked in when it sent. A relay copies it. When it's absent (older events), it's the origin thread's `thread.created.workspace`.
  - `PeerPair` (in `perm.asked.pairs`) and `peer.paired` gain `workspaces?: {sender: string; target: string}`: the two folders the pair card showed. `PeerSend` gains `approvedFolder?: string`, the target's folder on that card.
- **Pure helpers** in new `src/workspace/current.ts`, with no Bun APIs so the web imports them too:
  - `currentWorkspace(events)`: `thread.created.workspace`, unless a later `thread.workspace_changed` says otherwise (the pattern of `threadSettings`);
  - `sinceWorkspaceChange(events)`: the events after the latest `thread.workspace_changed`, or all of them.
- **The projection.** A migration with the next free `core-00N` id adds `workspace TEXT` to `threads`. `project()` sets it on `thread.created` and updates it on `thread.workspace_changed`. `listThreads` returns it, and a new `threadWorkspace(db, thread)` in `src/store/events.ts` reads the one row. EP's rebuild test covers the column.

## Where the current workspace is read

| Where | Reads | When it takes effect |
|---|---|---|
| The reply loop | `threadWorkspace(db, thread)`, one indexed row, at the start of **every step**, then the link check below | The step's tool context is built from it: `workspace`, `seen`, `claims`. A change made during a step takes effect at the next step. |
| Each tool call | `ctx.workspace`, fixed for the step | A call never sees its folder change under it. `run_command` builds its `defaultPolicy` from it, so the first command after a move is sandboxed in the new folder. `insideWorkspace` and `run_command` repeat the link check per call. |
| Permission checks (`asks.mayRun`) | The step's `ctx.workspace` for `resourceOf` and the peer-mode setting; the message's pinned `originWorkspace` for "use the chat's own rules" | Per call. |
| Checkpoints | The step's `ctx.workspace`, stored in `checkpoint.created.workspace` | Per step. |
| File claims | The step's `ctx.workspace` (`claims.forThread`, `afterCommand`) | Per step. |
| The peers seam (`chat()`) | `thread.created` folded with `thread.workspace_changed`, as it already folds titles | Per message sent or listed. |
| Rewind | The checkpoint's own `workspace` | Per rewind. |
| The browser | `currentWorkspace(events)` from the store; the sidebar from `ThreadSummary.workspace`, folded by `web/store.ts` | Per event. |

`seen` (the hashes that make stale edits refuse) is kept per thread **with the folder it was filled in**. When a step's folder differs, it starts empty. `seen` is keyed by absolute real path, so a file in an unrelated folder was never "seen" anyway. The reset matters for nested folders: after moving from `/proj` to `/proj/src`, `x.ts` is a file the model knew as `src/x.ts`. It must be read again before it can be edited, so the model re-grounds its paths.

## A folder that became a link

**The hole, on main today.** A workspace is stored as a real path, but `insideWorkspace` and `defaultPolicy` realpath it again on every call. If the folder is later replaced by a symlink, both follow the link. Any chat whose folder contains another chat's folder can do the swap with an ordinary sandboxed command: chat A in `/proj` runs `mv sub sub.old && ln -s ~ sub`, and chat B, which works in `/proj/sub`, now resolves its files in your home folder. Reproduced on this Mac against main: with B's stored folder swapped for a link to home, `insideWorkspace(B, ".zshrc", "write")` returns `~/.zshrc`, and `".ssh/config"` is readable. The file tools run in desk's own process, outside the sandbox, so `.zshrc` would run unsandboxed in the owner's next shell. `run_command` is refused for a link to home itself (`workspaceProblem`), but a link to `~/.ssh` or `~/Library/LaunchAgents` passes it. A leftover macOS daemon in an old folder can do the same swap. Moving a chat from `/proj` to `/proj/src` is exactly this nesting, so the fix comes first.

**The fix: the stored folder must still be its own real path.** `realpathSync(stored) === stored`, checked:
- **at the start of every step,** in `forStep`. If it fails, the execution ends before the model is asked, with the error "This chat's folder <stored> no longer exists, or is now a link to <real>; desk won't follow it. Move the chat to a folder to go on." No checkpoint, no tool, no claim;
- **in `insideWorkspace`,** before it resolves anything, since the swap can happen mid-step. It throws `OutsideWorkspaceError` with the same reason;
- **in `run_command` and `search`'s rg,** right before `defaultPolicy`, and again on its result: the command is refused unless the policy's workspace is the stored path itself. The sandbox then grants only that literal path, which a link swapped in later no longer matches;
- **in `list_files`' walk** (and `search`'s fallback scan), after each folder is read: the folder must still be its own real path, or the listing is refused;
- **in the rewind and changes routes,** for the checkpoint's own folder: 409 "<folder> was moved, removed or replaced by a link since this checkpoint, so desk won't restore into it."

**What's left.** A swap in the microseconds between the check and the sandbox reading its profile can still win on Linux, where bwrap binds the path when it starts. Open question 14 moves the check into `sandboxedSpawn` (a guard rail), where it sits closest to the spawn. The walk's check runs after each read, so a swap that is undone before the check (link in, read, real folder back) still shows that one folder's names; only opening each folder with no-follow, as the file tools do, would close it. A folder the owner renamed, or moved to another disk behind a link, now stops its chats with that message, and a move fixes it.

## The owner's change

### The route

`POST /api/threads/:id/workspace` with `{path: string (1..4096), from: string, keepRules?: boolean}`. `from` is the folder the page showed as current. It returns `{workspace, previous, changed}`.

| Status | When |
|---|---|
| 404 | No such thread. |
| 400 | A bad body, or the folder check below fails; the text is the reason. |
| 409 | A reply is running, or a rewind holds the thread: "Wait for the reply to end before moving this chat to another folder." |
| 409 | `from` isn't the current folder: "This chat moved to <current> meanwhile; check the folder and try again." This stops a second tab, or "Move back" on an older notice, from moving the chat somewhere the owner didn't mean, and keeps a relative path from resolving against a folder the owner didn't see. |
| 409 | The thread has no workspace (made before M2): "This thread was made before desk had workspaces. Start a new thread." Later also a self-edit thread (M7: "this thread works in its own worktree"). |
| 200, `changed: false` | The folder is the one already in use. Nothing is appended, as with the model and effort pickers. |

It takes `replies.hold(thread)`, which fails while a reply runs or a rewind holds, and releases it after the commit. So a message posted meanwhile waits (`untilReleased`) and is stored after the note, as with rewind. After the release it calls `replies.wake(thread)` too: a message from another chat that arrived during the hold found the thread held and wasn't taken, and nothing else would take it in.

`moveWrites` is computed and appended in one synchronous run, with no `await` between reading the events and the transaction. So no `peer.pending` or `file.claimed` can land between what it read and what it writes.

### The folder check

This is `checkFolder(input, base?)` in new `src/workspace/folder.ts`. It replaces `workspaceFolder` in routes.ts: `postThread` calls it without a base, and the move route and the tool call it with the current folder as base.

1. **No control or invisible characters:** C0 and C1 controls (U+0000 to U+001F, U+007F to U+009F), direction marks and overrides (U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069), and zero-width characters (U+200B to U+200D, U+FEFF): "a folder path can't hold control or invisible characters". A path is shown in the UI and the card, and returned to the model, so it must stay on one line and read as what it is. A folder named U+202E followed by `hss.` shows as `.ssh`, because the override reverses what follows it.
2. **Expand a leading `~`.**
3. **A relative path** resolves against `base` (the current folder). Without a base, it's refused with today's "workspace must be an absolute path".
4. **It must be an existing folder:** "<path> is not an existing folder". Neither path creates folders.
5. **Real path** (`realpathSync`). Everything after this point, and the stored value, uses it. On macOS this also resolves firmlinks and letter case: checked on this Mac, `/System/Volumes/Data/Users/<me>` and `/USERS/<ME>` both come back as `/Users/<me>`, so neither slips past the home check below. Check 1 runs again on the real path, since a link's target can hold what the typed path didn't.
6. **`workspaceProblem(real)`**, M3's check, imported unchanged. It refuses `/`, home, and any folder that equals, contains or lies inside a hidden path: `DESK_HOME`, `~/.desk*`, the checkpoint store, `DESK_HIDE`.
7. **New: no `.git` path component**, in any letter case: "<path> is inside a git folder's internals; pick the project folder". The control files there are protected, but other files under `.git` aren't, and a model working inside `.git` is never what anyone means.
8. **New: not a protected path itself** (`isProtected(real)`, imported), such as `src/sandbox` in a desk checkout: "<path> is protected by desk, so nothing in it could be written".

Checks 1, 7 and 8 apply to new threads too, which only refuses folders that never worked well. They live in `src/workspace/`, not in `workspaceProblem`, so no guard-rail file changes; open question 8 asks whether to move them there.

**The model's move is also refused** (`checkFolder(input, base, {forModel: true})`) for a folder that equals or lies inside:
- **a dot-entry directly in home,** such as `~/.ssh`, `~/.aws`, `~/.config`, `~/.cargo` or `~/.local`;
- **`~/Library`** (macOS);
- **a folder programs are run from:** every absolute entry of desk's `PATH`, and by name `~/bin`, `/usr/local`, `/opt/homebrew`, `/Applications` and `~/Applications` (macOS). They are named as well because a desk started as a service gets a short `PATH`, not the one in the owner's shell;
- **a folder in `readable`** (the toolchain folders and `DESK_READABLE`), which commands may only read;
- **desk's running checkout.** `folder.ts` finds the checkout as `src/sandbox/index.ts` does, from its own file's location.

A folder that contains any of these is refused too, such as `/usr` or the folder desk's checkout sits in.

The text: "<path> holds settings or programs that run outside desk's sandbox, so only the owner can move this chat there, from the chat header." A move grants commands write access to the whole folder, and in these folders a written file runs later with the owner's full rights: `~/.ssh/authorized_keys`, a `~/Library/LaunchAgents` plist, `~/.cargo/bin/cargo`, a `git` in `~/bin` or `/usr/local/bin` that the owner's shell finds before `/usr/bin/git`, or a desk source file that dev mode restarts into unsandboxed (M3's accepted risk). The approval card alone isn't enough there, because the model writes the reason the owner reads, and an injected README can write it too. The owner's own route allows these folders: it's the owner's machine (principle 6), and the header shows where the chat works.

**The model's move is refused as well** for a folder the sandbox hides from commands because every program shares it (`sharedFolders()` in `src/sandbox/index.ts`, docs/security/audit.md B-4): `tmpdir()`, `/tmp`, `/var/tmp`, `/var/folders`, `/Volumes` and `/run/user/<uid>`, plus `/dev` and `/proc`, which bwrap replaces with its own (the real ones hold the owner's terminals and every process's environment), a folder inside one, and a folder holding one. Everything inside `tmpdir()` is refused, not only another chat's `desk-<thread>` temp folder: on Linux `tmpdir()` is `/tmp`, where ssh-agent and other programs keep their sockets. The text: "<path> is shared with other programs or chats (temp files, sockets, devices, processes, disks), so only the owner can move this chat there, from the chat header." The owner may still pick a folder inside `tmpdir()`; `workspaceProblem` refuses everyone `tmpdir()` itself and a folder holding it.

### What one change writes

In one transaction, in this order, then published:

1. `thread.workspace_changed {workspace, previous, by: "owner"}`.
2. **With `keepRules`:** a copy of each `perm.rule` in effect in the previous folder (those in `sinceWorkspaceChange`), in order. Otherwise none carry over (see "Permission rules").
3. **Claims:** `file.released {path, thread, workspace: previous}` for each claim this chat holds in the previous folder (the latest claim per path from `latestClaims`, whether lapsed or not, since releasing a lapsed one is harmless).
4. **Waiting messages:** for each message from another chat that's waiting for this one (`waitingMessages`):
   - `peer.withdrawn {message, reason: "this chat moved to another workspace before reading it"}`;
   - for a question, also an answer into the asker, built like `answer()` in seam.ts with the question's origin and hops: "Answer from chat "<title>" (<id>): not read. The chat moved to another workspace before reading this question, so it went unanswered. Ask again if it still matters."
5. **The operator note** (owner path only): `msg.system {text}` with the fixed text below.

After the commit, each asker that got an answer is woken (`replies.wake`, added to the `Replies` type in routes.ts; reply.ts already returns it). The writes are computed by `moveWrites(db, thread, to, {by, callId?, keepRules?})` in new `src/workspace/change.ts`. It reads the thread's events once, and the route and the tool share it.

## The model's change: `change_workspace`

```
name: change_workspace
description: Move this chat to another folder, so that from your next step on, files and commands are
  there. Use it only when the owner asks to work in another folder or project. The owner approves every
  move. A relative path is taken from the current folder.
input: {path: string (1..4096), reason: string (1..500)}
kind: "other", parallel: false, checkpoint: false, title: "move to <path>"
```

`checkpoint: false`, because the tool changes no files: without it, a step holding only the move would snapshot the old folder for nothing.

- **Pinned like every tool.** Only threads created after WB have it (invariant 2). In older threads only the owner can move the chat.
- **Its run:**
  1. `checkFolder(path, ctx.workspace, {forModel: true})`. On a problem: "<problem>. This chat still works in <current>."
  2. The same folder: "This chat already works in <path>."
  3. **Ask, every time:** `ctx.ask({tool: "change_workspace", reason, summary, once: true})`.
     - `reason` is fixed desk text: "The model wants this chat to work in another folder. Commands will be able to write anywhere in it, everything this chat has read comes along, and 'Always' answers given here stop applying." When no thread works in the target now (one query on the `threads` projection), it adds: "No chat works in that folder now."
     - `summary` is `from <current>\nto <real target>`. When the typed path isn't the real one, a line `(<typed> is a link to <real target>)` follows. Then a blank line and `The model's reason: <reason>`, with the reason made one line: control and invisible characters (check 1's list) become spaces. So the reason can't fake a second "to" line, and the owner always reads the folder the move would really use.
     - `once: true` hides "Always" and makes `allow_always` a 409 (asks.ts already does this). The card puts the focus on Deny, as the peer card does.
  4. Anything but Allow: "The move wasn't allowed (denied, stopped, or desk restarted while asking). This chat still works in <current>." `ctx.ask` returns only a boolean, and a drain's cancel reaches the tool before the drain's own result, so the text mustn't claim the owner said no.
  5. `ctx.moveWorkspace(target)`. This runs `checkFolder` again on the real target, with `forModel`, since the disk may have changed while the card was open. It refuses if the real path differs from the one on the card, and checks the thread is still in `ctx.workspace`. Then it appends `moveWrites(..., {by: "model", callId})` through the reply loop's writer and wakes any askers. It never copies rules.
  6. The result: "This chat now works in <target> (it was <current>). From your next step on, files and commands are there. Paths and file contents from earlier refer to the old folder; re-read files before editing them."
- **Never allowed by a rule.** The built-in rows gain `{tool: "change_workspace", effect: "allow"}`. This is a guard-rail edit (GR1 below): without it, the `*` row would show a second, generic card with "Always" before the tool's own. With it, `mayRun` passes the call to the tool, which always asks. So:
  - an owner rule `{tool: "*", effect: "allow"}` still leaves the card;
  - a deny in `permissions.json` still denies, before any card;
  - no thread rule can ever allow it, because its only ask is `once`.
- **Never from another chat.** `asks.ts` gains `OWNER_ONLY = new Set(["change_workspace"])`, beside `READS`. In a peer-started execution, under either peer-mode setting, the call is refused before rules and before any ask: "Only the owner's own messages can move this chat to another folder." BG's `run_workflow` refusal can join the same set.
- **A child chat can move, as any chat** (child-chats.md, 2026-12-20). It starts in its parent's folder, or one inside it, or a folder the owner approved, and the folder is pinned in its own `thread.created`; after that it is its own chat, with its own `workspace` and move notes. Its own `change_workspace` call asks the owner every time, as any chat's does. Only a Ultracode workflow agent (`parent.by: "workflow"`, ultracode.md) can't: `change_workspace` is `chatOnly` there.

### The step boundary

The tool is `parallel: false`, so it runs alone in its batch. After each batch, `step()` compares `threadWorkspace` with `ctx.workspace`. If the thread moved, the step's remaining calls aren't run. Each ends with an error: "Not run: this chat moved to another folder earlier in this step. Call it again to run it in the new folder." Otherwise a `write_file` the model meant for the new folder would land in the old one. The step's checkpoint and its after-command claims check stay on the old folder, where everything in that step ran. The next step builds its context from the new folder.

## What the model is told

- **The owner's change:** the `msg.system` note, fixed desk text with no path:

  > The owner moved this chat to another workspace folder. From here on, files and commands are in the new folder; paths and file contents from earlier in this conversation refer to the old one. Re-read files before editing them.

  It's placed by Q's rule, as user text right after the first `msg.user` stored after it, which is the owner's next message or a released peer message. The request before the move is therefore a prefix of the one after it. The note isn't `shown`; the owner sees the change in the timeline instead.
- **Why no path in the note:** M3 keeps operator notes as fixed desk text, and putting the path in would need a request-builder change (a core primitive) to carry it as a separate block. The model can run `pwd` if it needs the path. Open question 3 revisits this when O8 puts the workspace into the request.
- **Two moves before the next message** give two notes, both placed there. That's harmless and keeps the rule simple.
- **The model's change:** its tool result says everything. No note is written.
- **`/workspace` itself never becomes a message.** The composer turns it into the route call, so the command's text never reaches the model.

## Permission rules follow the workspace

- **The thread's "Always" rules apply only in the folder where they were given.** `asks.mayRun` passes `threadRules(sinceWorkspaceChange(events))` instead of `threadRules(events)`. The rules hold workspace-relative paths and command lines, and their meaning was "in this project". This is asks.ts, not `src/permissions/`; `threadRules` itself is unchanged.
- **Nothing carries over silently.** The picker offers "Keep this chat's 'Always' answers (N)", unticked by default and shown only when N > 0. Ticking it appends copies after the change, so the log says exactly which rules apply. The model's change never keeps them, and its card says so.
- **Moving back doesn't revive old rules.** They were given before a later change. Keep them on each move, or answer again.
- **The owner's `permissions.json` is global** and applies in every folder, as today. The peers setting is keyed by real path, so the new folder's setting applies from the next call.

## Chats talking to chats

- **The boundary is the current workspace** of the sender and the target. `list_chats` and the cross-workspace ask read it through the seam's `chat()` fold.
- **Where a chain began is pinned, not looked up.** Today asks.ts ("use the chat's own rules") and seam.ts's relay check read the origin chat's folder as it is now. After a move that's wrong: if chat O starts a chain from W1 and the owner then moves O into W2, a relay from W2 into W2 would look as if it began in W2, and would skip both the pair ask and peer mode. So `deliverPeer` writes `originWorkspace` into each `peer.pending`: the sender's current folder for a chain the sender began, or the incoming `PeerStart.originWorkspace` for a relay. asks.ts compares the step's folder with it, and `pairsToApprove` checks the relay leg from it.
- **Pairs name their folders.** The pair card's `pairs` carry both chats' folders as shown, and "Always for this pair" copies them into `peer.paired.workspaces`. `mayReach` counts a mark only when both chats are in those folders now. The owner approved "chat A in W1 may message chat B in W2", not wherever either goes next. Moving both back revives the pair, since it's then exactly what was approved. A mark with no `workspaces` (older events) counts only while neither chat has a `thread.workspace_changed`. Nothing is written into the other chat; the rule is evaluated from the log. The header's paired list (AC) applies the same rule.
- **A card answered after the target moved doesn't send.** The owner can move an idle chat B while chat A's pair card about B is still open. `deliverPeer` with `approved: true` also takes the target folder the card showed, and refuses when B's current folder differs: "Chat B moved to another folder while the owner was asked; ask again." Without that, Allow would send A's message into a folder the card never named.
- **Waiting messages are withdrawn,** and questions are answered as not read (step 4 above). Their sender's boundary check was made against the old folder; read in the new one, an answer could carry the new folder's files to a chat the owner never approved.
- **Messages this chat sent stay.** An answer comes back to it in its new folder. Its own history already holds the old folder's content, so a move always carries what the chat knows; the card and the owner's picker say so ("everything this chat has read comes along"). The answer to a question asked before the move is the one thing that arrives later; it was approved to reach this chat, and the owner chose where the chat went.
- **Running work in peer mode** can't move: the tool refuses there, and the owner's route waits for the reply to end.
- **Claims:** this chat's claims in the old folder are released at once, so other chats there can write those files. Claims never cross workspaces (chats.md), so nothing is claimed in the new folder until this chat writes there. A command's after-the-fact check uses the step's folder.

## The agent's browser

A move closes the chat's browser (browser.md). Its `file://` pages, downloads and uploads belonged to the old folder, so desk closes it on `thread.workspace_changed`. The chat's next browser call opens a new, empty one in the new folder and says so. A move that drops the chat's "Always" answers also drops its network switch, so the new browser starts under the switch as it now stands.

## Checkpoints and rewind

- **Each checkpoint is of the folder its step ran in** (`checkpoint.created.workspace`). Shadow repos are already per folder (sha1 of the real path), so two folders never share one.
- **Rewinding a checkpoint from an earlier folder restores that folder's files.** It doesn't move the thread back. The changes route adds `{workspace, current}` to its answer, and the confirm says "These files are in <folder>, which this chat no longer works in."
- **The rewind note** gets a fixed variant when the folder isn't the current one: "The owner rewound files in this chat's earlier workspace folder to before step 4; 3 files were restored. This chat still works in its current folder. Re-read files before editing them."
- **`checkpoint.restored.workspace`** records the folder, so undoing that rewind (its `commitBefore`) restores the same folder.
- **Before restoring,** the route checks the checkpoint's folder: it must still be its own real path and pass `workspaceProblem`, or the answer is the 409 in "A folder that became a link". A rewind never restores into the current folder from another folder's snapshot: the shadow repo is chosen by the checkpoint's own folder, and a commit from one shadow repo doesn't exist in another.
- **Another chat may now work in that old folder.** A rewind there changes its files under it, as an edit outside desk would; claims don't stop the owner. The confirm lists the files, as today.
- **Rewinding to before the step that moved** restores files only. To move back, use "Move back" on the timeline's notice, which is a new owner change.
- **CK commit 2** (the first snapshot in the background at thread creation): when it has merged, a move starts the same background snapshot for the new folder.

- **A branch starts in its parent's folder at the fork point** (`thread.created.workspace`), and a move later moves only the thread it was made in (`docs/spec/branches.md`; G233 checks it: after main moves, the branch's header and `pwd` still say the old folder).

## A running reply

- **The owner can't move a running chat.** The route answers 409, the picker is disabled with "Stop the reply to change folders", and `/workspace` shows the server's text and keeps what was typed. No queued move: a move between two steps the model didn't ask for would act on paths it believes are elsewhere.
- **The model's own move** applies from its next step, and the rest of its step isn't run (above).
- **Stop while its card is open** cancels the ask, and nothing moves. A restart does the same, and the tool is never run again.
- **A restart right after a move** loses nothing: it's in the log and the projection.
- **Other chats' replies in the old folder** carry on. Released claims let them write files this chat held.
- **Processes from old-folder commands** end with their call, as M3 says. On macOS, a daemon that escaped the call keeps running inside the old folder's sandbox (M3's disclosed limit), so it can still write the old folder and the thread's temp folder after the move. The temp folder (`$TMPDIR/desk-<thread>`) belongs to the thread and stays the same across moves, so such a daemon can leave files there that new-folder commands see. It gains no new write access, and if it swaps a folder for a link, the link check stops the chat instead of following it.
- **Child chats** (child-chats.md, which replaced M5a's children here). A child works in the folder it was made for, pinned when it's made, and keeps it when its parent moves: the parent's move is not refused while a child runs, and a child can be moved on its own. Children in the old folder carry on there, as other chats' replies do (the bullet above), and one writer per folder across the family holds through rewind's check (`root`), not through this route. The earlier plan, to refuse the parent's move while a child runs, is dropped.

## Trust, quality, machines and self-edit (later specs)

- **M5a trust.** `thread.workspace_changed` gains `trusted`, pinned from `trust.json` for the new real path. The boundary uses it.
  - The `skill` and `agent` tool descriptions were pinned at creation, with the old folder's catalogue, and can't change. After a move, workspace-source entries in the pinned catalogue are refused: "that skill is from this chat's earlier folder".
  - The new folder's skills and profiles are reachable only through `skill {list: true}` results, as an untrusted folder's are, until a new thread.
  - BA carries this.
- **quality.md.** The thread's level stays. Detection, the per-folder `quality.json` entry, baselines, paused checks and the result cache key on the current folder from the next gate. A workspace `.desk/quality.json` counts only with the re-pinned `trusted` and an approved hash.
- **cloud.md.** A move stays on the thread's home machine. The picker lists that machine's workspaces (`workspaces.list`), and the event gains `workspaceId`. Moving a shared thread into a "keep on this machine" folder is refused (open question 11).
- **M7.** A self-edit thread works in its own worktree, and the route and tool refuse to move it.

## Redaction

- **`thread.workspace_changed` isn't redactable.** It's state, like `thread.created.workspace`, and the model never reads it.
- **The owner's note holds no path,** so there is nothing to redact there.
- **The model's path** lives in its `change_workspace` call: the `tool.started` input, the `tool.ended` output, and the `perm.asked` summary. "Redact command" and "Redact output" work as for any call. T's as-built rule blanks the ask's summary along with the call.
- **`/workspace` text** is never stored as a message.

## UI

All of this lives in a new web package, `workspace` (`src/web/packages/workspace/`), except where noted.

- **Chat header** (`chat.header`): "Folder: <name>", with the full path as the title and on focus, and a "Change" button that opens a small panel:
  - **Recent folders,** from `GET /api/workspaces`: up to 10, the current folders of the most recently active threads, the default included. Each shows its path and how many chats use it. One that now fails the check is shown disabled with its reason.
  - **"Other folder…":** a text field taking an absolute path, `~`, or a path relative to the current folder.
  - **"Keep this chat's 'Always' answers (N)",** shown only when N > 0.
  - **Move.** A refusal shows the server's text. On success, `desk.lastWorkspace` (EL's key) is set, since the owner is using that folder.
  - While running, the button is disabled with its reason.
- **Timeline:** a `message.renderer` for `thread.workspace_changed`: "Moved to <path> (from <previous>), by you." or "…, by the model, with your approval." It has a "Move back" button, which is the route with `path: previous` and `from: workspace` (the event's own), so on an older notice it gets the 409 instead of moving the chat somewhere unexpected. The panel posts `from` as the folder it shows. Paths are plain text.
- **Composer, `/workspace <folder>`:**
  - The `command` slot's contributions gain an optional `slash` name. The package contributes `{id: "workspace.move", title: "Move this chat to another folder", slash: "workspace", run}`.
  - The composer (`chat-view/composer.tsx`) checks a leading `/<word>` against contributions with that `slash` (through a `contributionsOf(name)` export from slots.tsx). On a match it calls `run({store, thread}, args)` instead of posting a message. An unmatched `/word` is sent as text, as M5a says.
  - `/workspace` alone shows "This chat works in <path>. Type /workspace <folder> to move it."
  - `/workspace <folder>` posts the folder the header shows as `from`, like the panel.
  - On success, the text clears. On failure, it stays and the error shows.
- **Sidebar** (`threads/sidebar.tsx`): the folder's name under each title, muted, with the full path as its title. It comes from `ThreadSummary.workspace`.
- **The approval card** (`safety/approvals.tsx`): an ask with `once` shows no "Always for this thread", which is right for any once-only ask.
- **Rewind confirm** (`safety/rewind.tsx`): names the folder when it isn't the current one.
- **Peers views** (`peers/claims.tsx`, `cards.tsx`, `settings.tsx`, `marks.tsx`): read the current folder, and the paired list drops pairs made before a move.

## The folder picker (2026-12-19)

The owner, 2026-12-19: "the workspace selector should show the folder picker, not just text." Until now every place that names a folder (the New thread panel, Settings → New threads, and the chat header's "Change") took a typed path plus a list of recent folders. A browser can't hand desk an absolute path (`showDirectoryPicker` hides it), so desk browses folders itself.

- **`GET /api/folders?path=<abs>`** in `src/http/workspace.ts`, behind the same `guarded()` as `/api/workspaces`. It lists the subfolders of one folder: `{path, parent, home, entries: [{name, git, hidden, link?, own?}], more}`. Never files, and never what is inside a subfolder beyond whether it holds `.git`.
  - With no `path`, or a blank one, it lists the owner's home. Any other `path` is used as given, never trimmed, so a folder whose name ends in a space opens as itself. `~` is expanded. A relative path, or one with control or invisible characters, is refused.
  - `path` in the answer is the real path, so a link to a folder shows where it really leads. Links are listed (`link: true`) and followed only when opened. Whatever folder is finally used goes through `checkFolder`, as a typed path does.
  - **desk's own data stays out.** A folder inside `hiddenPaths()` (the data folder, `~/.desk*`, `DESK_HIDE`) or `protectedPaths()` is never listed; asking for one answers "<path> is desk's own data". Inside a listing, such a subfolder is shown greyed (`own: true`) and can't be opened.
  - **At most 500 entries,** sorted by name, visible ones before hidden ones; `more: true` says the rest were left out.
  - **Errors in plain words:** "<path> doesn't exist", "<path> is not a folder", "desk can't open <path>: no access". Each is a 400.
- **One picker,** `src/web/folder-picker.tsx` and its `.css`, used in all three places. The text field stays, for pasting a path. A "Browse" link opens a panel in the page's flow (the sidebar would clip a floating one):
  - shortcuts at the top: Home, the default folder and the recent folders;
  - a breadcrumb of the current path, each part clickable;
  - a filter field that takes the focus: typing filters, ↑ and ↓ move, Enter opens the folder, Backspace on an empty filter goes up, Escape closes;
  - the subfolders, with a small "git" mark; hidden ones behind a "Hidden" toggle;
  - a double-click opens only the folder clicked: the list and the crumbs redraw under the pointer, so the second click is skipped;
  - "Use this folder", which puts the path in the text field.
- **What it replaces.** New thread's inline recent list moves into the picker's shortcuts. The header's recent list stays, since it says how many chats use each folder and which can't be used.

## Routes

| Route | Body | Returns |
|---|---|---|
| `POST /api/threads/:id/workspace` | `{path, from, keepRules?}` | `{workspace, previous, changed}`; 404, 400 or 409 as above |
| `GET /api/workspaces` | | `[{path, threads, problem?}]`: at most 10, most recently used first, the default included. One grouped query on `threads`. |
| `GET /api/threads/:id/checkpoints/:eventId/changes` | | adds `workspace` and `current: boolean` |
| `GET /api/folders?path=<abs>` | | `{path, parent, home, entries, more}`, see "The folder picker"; 400 with the reason |

Both new routes go in new `src/http/workspace.ts`, spread into `createRoutes` with one line, as EL's `threads.ts` is. Both pass `guarded()`. `serve.ts` doesn't change.

## Invariants

| Invariant | How it holds |
|---|---|
| 1. The log is the truth | A move is an event. Its consequences are events in the same transaction, computed in the same synchronous run as the read. The `workspace` column is a projection rebuilt from the log. The route ships only once every reader folds the event (WA4), so no stored move is ever ignored. |
| 2. Append-only | Nothing earlier is touched. The system prompt and pinned tools stay as created. The model learns from a new note or a tool result. |
| 3. The request builder is pure, and prefixes hold | `request.ts` doesn't change. The owner's note uses Q's placement; the model's move is an ordinary tool result. Tests check that request N is a prefix of N+1 across both kinds of move. |
| 4. One owner for reply state | The route uses `replies.hold`. The step boundary and the per-step context are in the reply loop. |
| 5. No cost growing with history on the request path | One projection row and one `realpathSync` per step. The route reads the thread's events once, off the request path. `moveWrites` also reads every `file.claimed` and `file.released` event, as `claims.check` already does on every write; it runs once per move, not per step. `GET /api/workspaces` is one grouped query. |
| 6. Security | The routes are guarded. Paths render as text and hold no control or invisible characters. The tool asks every time, never for peers, and never targets folders whose files run outside the sandbox. The stored folder must still be its own real path at every step, file tool call, command and rewind. The sandbox policy is built per call from that checked folder, and `sandboxedSpawn` runs `workspaceProblem` again. Pairs and the "began here" check use folders pinned when they were approved or sent. |

## Packages

Each commit holds at most 150 lines of code and 150 of tests, with tests and typecheck green.

### WA0: a folder that became a link (1 commit, first, on its own)

This closes a hole on main today, so it ships first and doesn't wait for the rest.
- `src/tools/paths.ts`: `insideWorkspace` refuses when `realpathSync(workspace) !== workspace`.
- `src/tools/run-command.ts`: the same check before `defaultPolicy`.
- `src/http/routes.ts`: the rewind and changes routes check the checkpoint's folder the same way, plus `workspaceProblem`, and answer 409.
- Tests:
  - with a thread's folder swapped for a link to a fake home, `read_file` of `.ssh/config` and `write_file` of `.zshrc` are refused, and nothing outside the old folder changes;
  - `run_command` in a folder swapped for a link to a fake `~/.ssh` is refused before it spawns;
  - a rewind into a swapped folder is a 409 and restores nothing;
  - a folder that was removed gives the same clear refusal, not a crash.

### WA: the event and the owner's move (4 commits, after WA0)

**Nothing can store a move before everything reads it.** The route's spread line into `createRoutes` lands in WA4, the last WA commit, and WA2's tests call the route object directly. Until WA4, no build can append a `thread.workspace_changed` that the loop, checkpoints, asks or the seam would ignore. That's also what makes the fallback for a `checkpoint.created` with no `workspace` (`thread.created.workspace`) true.

- **WA1: the event, the folder check, the projection.**
  - Types: the event, the `workspace?` fields, `ThreadSummary.workspace` (additive; reported in the commit body).
  - `src/workspace/current.ts`.
  - `src/workspace/folder.ts`, with `postThread` switched to it: a move of `workspaceFolder`, plus checks 1, 7 and 8 and the `forModel` refusals.
  - The migration, `project()`, `listThreads` and `threadWorkspace`.
  - If this passes 150 lines, `folder.ts` and its tests go first as a commit of their own.
  - Tests:
    - the folds, with and without moves;
    - `checkFolder` refuses: a relative path without a base, a file, `/`, home, home through `/System/Volumes/Data` and in other letter case (macOS), `DESK_HOME`, a folder inside `~/.desk`, a `.GIT` component, a newline, a right-to-left override, a link whose target holds a newline, `src/sandbox` in a checkout;
    - with `forModel`, it also refuses `~/.ssh`, `~/Library/LaunchAgents`, a `readable` folder, a folder on `PATH`, `~/bin`, `~/Applications`, `/usr/local/bin`, desk's checkout and a folder containing one of them, and the owner's path allows them;
    - a relative path resolves against the base;
    - the projection follows a move, and the rebuild matches.
- **WA2: the route and the writes.** `src/workspace/change.ts` (`moveWrites`), `src/http/workspace.ts` (both routes, not yet spread into `createRoutes`), and `wake` on `Replies`.
  - Tests:
    - every status in the table, including a stale `from`;
    - a peer message that arrived during the hold is taken in after it;
    - the same folder appends nothing;
    - the writes come in order, in one transaction;
    - claims in the old folder are released;
    - a waiting send is withdrawn, and a waiting ask is withdrawn and answered "not read", with the asker woken;
    - `keepRules` copies exactly the rules since the last move;
    - the note's text is exact;
    - a message posted during the move is stored after the note;
    - the next request extends the previous one, with the note after the owner's text.
- **WA3: the loop reads the current folder.**
  - New `src/workspace/context.ts`, `createWorkspaceContexts({db, eventsOf, append, claims, wake})`, with `forStep(thread, base)`. It returns the step's `ToolCtx` with `workspace`, `seen` (reset on a new folder) and `claims`, or the link check's refusal, which ends the execution as failed with that text. It takes `seenByThread` out of reply.ts, so reply.ts barely grows (it's at 478 lines now).
  - reply.ts builds the context per step and writes `checkpoint.created.workspace`.
  - `asks.ts`: rules since the last move, and "began here" from the message's `originWorkspace`.
  - Tests (fake model, with a test tool that appends a move between steps):
    - the next step's `run_command` runs with its cwd in the new folder, and can't write the old one;
    - a folder swapped for a link between two steps ends the execution before the model is asked, with no checkpoint;
    - `edit_file` on a nested-folder file read before the move is refused until it's read again;
    - a network "Always" from the old folder asks again;
    - each checkpoint names its folder.
- **WA4: peers and rewind follow the move.**
  - `seam.ts`: `chat()` folds moves; `deliverPeer` writes `originWorkspace` and refuses an approved send whose target moved; `mayReach` counts a pair only in its folders; the relay leg uses `originWorkspace`.
  - `http/peers.ts`: the owner's claim override uses the current folder.
  - `routes.ts`: `findCheckpoint` uses the checkpoint's folder, the changes route adds `workspace` and `current`, there is the rewind note variant, `checkpoint.restored.workspace` is written, and the one spread line for `src/http/workspace.ts`.
  - Tests:
    - after B moves, A's send asks for the pair, and an earlier pair no longer counts; after both move back, it counts again;
    - B moved while A's pair card was open: Allow sends nothing, and "Always" counts for no folder pair either chat is in;
    - the origin chat moved into the target's folder after starting a chain: a relay from there still asks for the pair, and runs in peer mode under "use the chat's own rules";
    - `list_chats` shows B's new folder;
    - "use the chat's own rules" no longer applies to a message from B's old folder;
    - rewinding an old-folder checkpoint restores that folder and leaves the new one alone, with the variant note;
    - undoing that rewind restores the same folder.

### WB: the model's tool (2 commits, after WA)

- **WB1: `change_workspace`.**
  - `src/workspace/tool.ts` and its `registry.ts` entry.
  - `ToolCtx.moveWorkspace`, set by `forStep`.
  - `OWNER_ONLY` in asks.ts.
  - The built-in row in `rules.ts` (GR1).
  - Tests:
    - the ask is `once`, and `allow_always` gets 409;
    - allow moves, deny doesn't, with the exact results;
    - with `{tool: "*", effect: "allow"}` in the owner's file, it still asks;
    - a deny in the owner's file denies with no card;
    - a peer-started execution is refused with no `perm.asked`, under both peer modes;
    - a folder made invalid while the card was open is refused at `moveWorkspace`, and so is one swapped for a link to another folder;
    - a typed path that's a link puts the real target and the "is a link to" line on the card;
    - a reason holding a newline and "to /etc" shows as one line after the folders;
    - a drain while the card is open gives the neutral "wasn't allowed" result;
    - `~/.ssh` and desk's checkout are refused before any card;
    - an older thread without the tool gets "There is no tool named change_workspace".
- **WB2: the step boundary.** In `reply.ts`, calls after a move in the same step aren't run, and each gets its result.
  - Tests:
    - `[change_workspace, write_file]` in one step: the write doesn't run, its result says why, and every `tool_use` stays paired;
    - the next step writes in the new folder;
    - Stop while the card is open moves nothing;
    - after a restart with the card open, the ask is cancelled and the tool isn't run again;
    - the prefix property holds across the step.
  - If `reply.ts` would pass 500 lines, the check moves into `context.ts` as `movedSince(thread, workspace)`.

### WC: the UI (3 commits, after WA; alongside WB)

- **WC1: the header and the timeline.**
  - The `workspace` package: the header panel, with recent folders, other folder, keep rules, disabled while running.
  - The `thread.workspace_changed` renderer with Move back.
  - `web/store.ts` folds `ThreadSummary.workspace`.
  - Registration in `packages/index.ts`.
  - Tests:
    - the panel posts the chosen folder;
    - keep rules appears only with rules;
    - it's disabled while running;
    - a refusal shows its text;
    - the notice renders a path with `<b>` as text;
    - Move back posts `previous` with the notice's own folder as `from`, and an older notice's Move back shows the 409's text.
- **WC2: `/workspace`, the sidebar, once-only cards.**
  - `slots.tsx`: the `slash` field and `contributionsOf`.
  - The composer intercept.
  - The sidebar's folder name.
  - `approvals.tsx` hides "Always" for `once`.
  - Tests:
    - `/workspace ../b` calls the route and posts no message;
    - `/unknown x` posts as a message;
    - a failed move keeps the text;
    - the sidebar shows the name, with the path as its title;
    - a once-only card has no "Always".
- **WC3: peers and rewind views.** `peers/claims.tsx`, `cards.tsx`, `settings.tsx`, `marks.tsx`, and `safety/rewind.tsx`.
  - Tests:
    - claim marks use the current folder;
    - a pair made before a move isn't listed;
    - the rewind confirm names an earlier folder.

### WD: docs and acceptance (docs only, after WA to WC)

- Add G169 to G179 to `docs/uat/golden-path.md`.
- Add a one-line pointer to this spec in m2.md (workspace check), m3.md (Q's notes) and chats.md (boundary), each saying the workspace can now change.
- Write the as-built notes here, run the flows (logged in `docs/uat/runs.md`), and run `show-docs`.

## Guard-rail edits for the owner

| # | File | Change | Why |
|---|---|---|---|
| GR1 | `src/permissions/rules.ts` | One `BUILTIN_RULES` row: `{tool: "change_workspace", effect: "allow"}`, commented "the tool asks the owner itself, every time, never Always" | Without it, the `*` row puts a generic card with "Always for this thread" in front of the tool's own once-only card. The owner's denies still win. |
| GR2 | `src/sandbox/index.ts` | Export `readablePaths()`: the `readable` list `defaultPolicy` already builds (`READABLE_IN_HOME` plus `DESK_READABLE`, at both ends). No behaviour changes. | The model's move refuses `readable` folders (WA1). Copying the list into `folder.ts` would drift from the sandbox's own. |

No other guard-rail file is edited: the new folder checks live in `src/workspace/folder.ts` and import `workspaceProblem`, `isProtected`, `protectedPaths` and `readablePaths`; `serve.ts` doesn't change (the routes are spread inside `createRoutes`, whose deps don't change). WA0's link check is in `src/tools/paths.ts` and `run-command.ts`, which aren't guard rails; open question 14 moves it into the sandbox later.

If O11 lands first, these files become guard rails too and must be named:
- `src/loop/asks.ts` (WA3, WB1);
- `src/http/routes.ts` (WA0, WA1, WA2, WA4);
- `src/peers/seam.ts`'s boundary check (WA4).

## Build order and file ownership

**Wave 6b:** after wave 6 merges and before wave 7, so EY's UAT runs G169 to G179 with the rest. These packages touch files earlier waves own:
- `routes.ts`: EG, CK, EL, ER and EU;
- `types.ts`: CB·CD, EL and EO;
- `store/events.ts`: EP and EL;
- `web/store.ts`, `threads/*`, `slots.tsx` and `composer.tsx`: EB, HI, EL, ES, EV and EN.

| Order | Package | Owns (edits) |
|---|---|---|
| 0 | WA0 | `src/tools/paths.ts`, `src/tools/run-command.ts`, `src/http/routes.ts` (rewind and changes); new `test/tools/workspace-link.test.ts`. It can merge before wave 6b, as a fix. |
| 1 | WA | `src/types.ts`, new `src/workspace/{current,folder,change,context}.ts`, new `src/http/workspace.ts`, `src/http/routes.ts`, `src/store/events.ts`, `src/loop/reply.ts`, `src/loop/asks.ts`, `src/peers/seam.ts`, `src/http/peers.ts`, `src/sandbox/index.ts` (GR2, once approved); new `test/workspace/*`, new `test/http/workspace.test.ts`, `test/store/rebuild.test.ts`, `test/loop/checkpoints.test.ts`, `test/peers/*` |
| 2, parallel | WB | new `src/workspace/tool.ts`, `src/workspace/context.ts`, `src/tools/registry.ts`, `src/types.ts` (`ToolCtx`), `src/loop/asks.ts`, `src/loop/reply.ts`, `src/permissions/rules.ts` (GR1, once approved); new `test/workspace/tool.test.ts`, new `test/loop/workspace-step.test.ts` |
| 2, parallel | WC | new `src/web/packages/workspace/*`, `src/web/packages/index.ts`, `src/web/store.ts`, `src/web/slots.tsx`, `chat-view/composer.tsx`, `threads/sidebar.tsx`, `safety/approvals.tsx`, `safety/rewind.tsx`, `peers/{claims,cards,settings,marks}.tsx`; new `test/web/workspace.test.tsx`, `test/web/composer.test.tsx`, `test/web/peers-*.test.tsx` |
| 3 | WD | `docs/uat/*`, `docs/spec/{m2,m3,chats,workspace-change}.md` |

WB and WC share no file. WC builds against WA's routes and runs its approval-card test on a fixture `perm.asked`, so it doesn't wait for WB. Cherry-pick order: WA0, WA, WB, WC, WD.

## Golden paths

Scratch setup: two folders, `~/ws-a` (with `notes.txt`) and `~/ws-b` (with `readme.txt`).

| Id | Do | Expect |
|---|---|---|
| G169 | Make `~/ws-a/sub`. Start chat B in `~/ws-a/sub` and chat A in `~/ws-a`. In a terminal, run `mv ~/ws-a/sub ~/ws-a/sub.old && ln -s ~/.ssh ~/ws-a/sub`. In B: "list the files, then read config". Then, in a third chat in `~/ws-a`, ask the model to move to `~/.ssh`, and to `sub`. | B stops before asking the model, with "This chat's folder … is now a link to …/.ssh; desk won't follow it". No content of `~/.ssh` appears anywhere. The model's moves are refused before any card: `~/.ssh` as a folder only the owner can choose, and `sub` the same way, naming its real path. Undo the link afterwards. |
| G170 | In a chat in `~/ws-a`, ask "list the files". Change the folder from the header to `~/ws-b` (from the recent list or Other folder). Ask "list the files" again. | The header, the sidebar and a timeline notice ("Moved to …/ws-b, by you") show the move. The second listing is `readme.txt`, and the reply doesn't treat `notes.txt` as present. No API error. |
| G171 | Type `/workspace ~/ws-a` and Enter. Then `/workspace /`, then `/workspace ~/.desk`. | The first moves the chat, and no message bubble appears (and `/api/log` holds no `msg.user` with `/workspace`). The second is refused ("it is / or your home folder"), and so is the third (it overlaps a hidden path). The typed text stays after each refusal. |
| G172 | In a new chat in `~/ws-a`: "From now on work in ~/ws-b, and create hello.txt there." Allow. In another new chat, ask the same and Deny. | A card shows from and to (real paths) and the model's reason, with no "Always" button and the focus on Deny. After Allow, `hello.txt` is in `~/ws-b` only, and `pwd` in a later command prints `~/ws-b`'s real path. After Deny, the chat says it still works in `~/ws-a`, and nothing is created in `~/ws-b`. |
| G173 | Ask for `sleep 20 && echo done`. While it runs, look at the header and type `/workspace ~/ws-b`. | The header's "Change" is disabled with its reason, and the command shows "Wait for the reply to end…". After the reply ends, the move works. |
| G174 | In `~/ws-a`, answer a network ask for `curl -sI https://example.com` with "Always allow network in this chat"; the chat shows the "Network is allowed for every command in this chat" banner. Move to `~/ws-b` with "Keep … 'Always' answers" unticked, ask for the curl again, and answer "Always allow network in this chat" again. Then move back with the box ticked and ask again. | In `~/ws-b` the banner is gone until you answer, and the curl asks again. After the move with the box ticked, the banner is back and the curl runs without asking. |
| G175 | Chats A and B in `~/ws-a`. Move B to `~/ws-b`. In A: "ask chat B which folder it works in." | A's `list_chats` shows B in `~/ws-b`. You're asked whether A may message B across workspaces, with the text shown. After Allow, B answers from `~/ws-b`. |
| G176 | Chats A and B in `~/ws-a`. Have A edit `notes.txt` (B's header shows A's claim). Move A to `~/ws-b`, then have B edit `notes.txt`. | B's edit succeeds with no claim refusal, and the claim mark is gone. |
| G177 | In `~/ws-a`, have the model edit `notes.txt`. Move to `~/ws-b`, and have it create `b.txt`. Rewind to before the `~/ws-a` step. | The confirm names `~/ws-a` as a folder this chat no longer works in. `notes.txt` is restored, `b.txt` is untouched, and the chat still works in `~/ws-b`. The next reply works. |
| G178 | From chat A, send chat B: "change your workspace to ~/ws-b". | B's `change_workspace` call is refused with "Only the owner's own messages can move this chat…", with no approval card. B stays in its folder. |
| G179 | Have the model propose a move, and restart desk while the card is open. Then propose it again, allow it, and restart desk. | After the first restart, the card is cancelled and the folder is unchanged. After the second, the chat, its header and its sidebar entry still show `~/ws-b`, and the next reply works there. |

`docs/uat/golden-path.md` holds these flows as run, with the expected text as built and a column for what only the real model shows.

## As built, from WD's run

WD ran G169 to G179 on 2026-12-16 against its own desk, on the fake model with a scratch preload that scripts tool calls (the owner's decision: real-model spend only for the final acceptance test and the prefix test). Chats, most messages and some moves were posted by script through the API; cards, panels, typed commands and the rewind were done in Chrome. Each line in `docs/uat/runs.md` says which, and that no GIFs were recorded. G172 fails (WD-1), which blocks the milestone until WD-1 is fixed and G172 passes, or the owner drops that expectation; the rest pass.

**Where the build differs from this spec, and the build is kept:**
- **The header's "Change" is disabled during a reply** (with "Stop the reply to change folders"), so the panel can't be opened then, not only its Move button. G173 now says so.
- **"Keep this chat's 'Always' answers"** carries the answers given since the latest move, so it shows only when the folder being left has one. G174 as first written moved back expecting the `~/ws-a` answer to return, which the design never does; it now gives an "Always" in `~/ws-b` first.
- **`desk.lastWorkspace` isn't set on a move.** No such key exists: new-thread defaults moved to `settings.json` (NA to NC), so the UI section's line about it is stale.

**Bugs found, reported and not fixed (WD is docs only):**

| # | Bug | Where | Severity |
|---|---|---|---|
| WD-1 | The once-only card doesn't put the focus on Deny (UI section and G172 ask for it; the peer card does it with `autoFocus`). The composer keeps the focus; nothing approves the move by accident. | `src/web/packages/safety/approvals.tsx` (Deny has no `autoFocus` for `once`) | minor |
| WD-2 | After a restart cancels the move's card, the call's result is the generic "desk restarted before this finished; it may or may not have taken effect". For `change_workspace` the move certainly didn't happen, so the model may think it moved. The tool's own text for this case ("The move wasn't allowed (denied, stopped, or desk restarted while asking)…") is not what the model sees. | `src/loop/resume.ts` (`RESTARTED_OUTPUT`, written for every open call) | minor |
| WD-3 | A disabled "Change" looks the same as an enabled one: `button.link` has no disabled style. | `src/web/styles.css` (`button.link`) | nit |
| WD-4 | The panel's recent folders include the chat's own folder, which moves nowhere (the route answers `changed: false`). | `src/web/packages/workspace/header.tsx` | nit |

## Done means

- WA0, WA, WB and WC are merged one at a time, with the full suite (`bun test --timeout 20000`) and typecheck green after each.
- GR1 and GR2 are approved by the owner, or WB (GR1) and WA1 (GR2) wait for them.
- The prefix-property tests pass for both kinds of move on the fake model. The opt-in real-model test (`DESK_REAL_MODEL_TEST=1`) gains an owner move and passes with `prefix_mismatch_behavior: "error"`.
- G169 to G179 pass in Chrome with the real model, logged in `docs/uat/runs.md`.
- WD's pointers and as-built notes are written, and `show-docs` has run.

## Open questions

| # | Question | Recommendation |
|---|---|---|
| 1 | Should the model be able to propose a move at all? | Yes, with a once-only card every time. Natural-language requests ("work in ~/x") are the owner's command too, and the card makes that command explicit. |
| 2 | Skip the card when the owner's latest message names the folder? | No. Matching text is fragile ("don't move to ~/x"), and a click is cheap. |
| 3 | Should the note name the new folder? | Not now: fixed text keeps M3's rule and leaves the request builder alone. When O8 puts the workspace into the request, its builder change should also place the new path as a separate user text block after the note. |
| 4 | Do "Always" answers carry over on the owner's move? | Not by default; an opt-in box. Never on the model's move. |
| 5 | Messages waiting for a chat that moves | Withdraw them all, and answer questions as "not read". Re-checking each one's boundary at release would be finer, but it's more code in reply.ts for a rare case. |
| 6 | A move requested while a reply runs | 409 now. A queued move ("after this reply") can come later if the owner wants it. |
| 7 | Relative paths | Resolve against the current folder, for `/workspace` and the tool. The new-thread form stays absolute-only, since it has no current folder. |
| 8 | Move checks 1, 7 and 8 into `workspaceProblem`, so `sandboxedSpawn` refuses them too? | Yes, later, with N1 or O11, as a named guard-rail edit. They're usability checks, not escapes: the sandbox already protects `.git` control files and protected paths. |
| 9 | Golden-path ids | G169 to G179, because G140 to G154 belong to cloud.md and EJ holds G160 to G168. (signin.md says this spec uses G160 to G179; it means G169 to G179, and SE numbers from G180 either way.) |
| 10 | `/workspace` against an M5a skill named `workspace` | The composer command wins. M5a's Settings lists the skill as shadowed. |
| 11 | Moving a shared thread into a "keep on this machine" folder (cloud.md) | Refuse ("start a new thread there"), since the thread's history is already on other machines. |
| 12 | Should rewinding to before a move also move the thread back? | No. Rewind restores files; the timeline's "Move back" is one click. |
| 13 | The per-thread temp folder carries across moves | Keep it. It belongs to the thread, like its history, and splitting it per folder adds cleanup for no safety gain. A leftover macOS daemon can still write it (see "A running reply"). |
| 14 | Move the link check into `sandboxedSpawn` and `defaultPolicy`? | Yes, with N1 or O11, as a named guard-rail edit: it then covers checkpoint git too, and sits closest to the spawn. WA0 puts it in the callers so the hole closes without waiting for a guard-rail approval. |
| 15 | Should the owner's own move also refuse the folders the model can't pick (`~/.ssh`, `~/Library`, `readable`, desk's checkout)? | No, but the panel could warn: "Commands will be able to write here, and files here run outside the sandbox." Principle 6 lets the owner loosen anything, visibly. A warning is a WC follow-up if the owner wants it. |
| 16 | Kill a thread's leftover processes on a move? | Not now. M3 already kills a call's whole session when it ends; only a daemon that double-forks and calls `setsid` survives, and it stays in the old sandbox. |

## Review log

### Review 1, 2026-12-16: adversarial, security first

Read against main on 2026-12-16, once every tab had a close button: `reply.ts`, `asks.ts`, `seam.ts`, `claims.ts`, `claim-state.ts`, `release.ts`, `request.ts`, `routes.ts`, `sandbox/index.ts`, `tools/paths.ts`, `run-command.ts`, `checkpoints/git.ts`, `http/peers.ts`, `approvals.tsx`. Fixed in the spec above:

| # | Finding | Fix |
|---|---|---|
| 1 | **A folder swapped for a link escapes, on main today.** `insideWorkspace` and `defaultPolicy` realpath the stored folder on every call, so a chat whose folder holds another chat's folder can `ln -s ~ sub` and send the other chat's file tools into home. Reproduced: `insideWorkspace` returned `~/.zshrc` for a write and `~/.ssh/config` for a read. Moves make nested folders routine. | New section "A folder that became a link" and package WA0, first and on its own: the stored folder must still be its own real path at every step, file tool call, command and rewind. Golden path G169. |
| 2 | **The model could move into folders whose files run outside the sandbox** (`~/.ssh`, `~/Library/LaunchAgents`, `~/.cargo/bin`, desk's own checkout), on a card whose reason it writes itself. | `forModel` refusals in the folder check; only the owner's route reaches those folders. GR2 exports the `readable` list. |
| 3 | **The card could mislead.** It showed the typed target, not the real one behind a link; the model's reason could hold newlines that fake a "to" line; bidi overrides and zero-width characters passed check 1; check 1 ran only on the typed path, not on a link's target. | The card shows the real target and an "is a link to" line, the reason is made one line, check 1 covers C1, direction and zero-width characters and runs again on the real path, and Deny has the focus. `moveWorkspace` refuses if the real target differs from the card's. |
| 4 | **"Began here" read the origin chat's folder as it is now.** An origin that moved into the target's folder after starting a chain would let a relay skip the pair ask and peer mode. | `originWorkspace` pinned in `peer.pending` and `PeerStart`; asks.ts and the relay check use it. |
| 5 | **A pair card answered after the target moved** would send to, and "Always" would pair with, a folder the card never named. The "stored after the latest move" rule didn't catch it, since the answer is stored after the move. | Pairs carry the folders on the card; `mayReach` counts a mark only in those folders; an approved send refuses if the target moved. |
| 6 | **Shipping order.** WA2 shipped the route before WA3 and WA4 made the loop, checkpoints, asks and seam read the event, so a build could store a move that commands ignored, and the checkpoint fallback would then be wrong. | The route's spread line lands in WA4. |
| 7 | **A stale "Move back", or a second tab,** could move the chat somewhere unexpected, and a relative path resolved against a folder the owner hadn't seen. | The route takes `from` and answers 409 when the chat moved meanwhile. |
| 8 | **A peer message that arrived during the route's hold was stranded:** `takeMessage` skips held threads, and `release` starts nothing. | The route wakes the thread after releasing. |
| 9 | **The tool's deny text was wrong after a drain:** `cancelWaiting` resolves the ask, and the tool's result, "The owner didn't allow", is written before the drain's own. | A neutral result naming the possible causes. |
| 10 | **Rewind into an old folder** didn't re-check it; it may since have been removed, hidden or swapped. | The rewind and changes routes check the checkpoint's folder (WA0). Restoring the new folder from an old snapshot can't happen, since the shadow repo comes from the checkpoint's own folder. |
| 11 | A step holding only `change_workspace` took a needless snapshot of the old folder. | `checkpoint: false` on the tool. |
| 12 | Children (M5a) pinned to the parent's folder would keep writing the old folder after the parent moved. | Superseded by child chats (2026-12-20): a child keeps the folder it was made for, and the move isn't refused. |

**Checked and found sound:**
- **Firmlinks and letter case:** Bun's `realpathSync` on this Mac turns `/System/Volumes/Data/Users/<me>` and `/USERS/<ME>` into `/Users/<me>`, so neither passes the home check. A WA1 test keeps it so.
- **Prefix (invariant 3):** the owner's note is placed by Q's rule after the next `msg.user`; the model's move is an ordinary tool result; skipped calls after a move get results in the same step; a refused step ends before the model is asked, with nothing added to the conversation. `request.ts` doesn't change.
- **One owner of reply state (invariant 4):** the route uses `hold`, `release` and `wake`; the step boundary, the per-step context and the model's move are in the reply loop.
- **Always rules, claims, the peer setting and checkpoints** are per folder as designed: rules from `sinceWorkspaceChange`, claims released in one transaction, the setting read per call from the step's folder, and shadow repos keyed by real path.
- **Peer-started work** can't move the chat: `OWNER_ONLY` refuses before rules and asks, under both peer modes.
- **A running command or in-flight edit** can't act on the new folder: the owner can't move a running chat, and after the model's own move the rest of its step isn't run.

**Left open:** a Linux race in the microseconds between the link check and bwrap binding the folder (open question 14); a leftover macOS daemon keeps its old-folder sandbox and the shared temp folder (open questions 13 and 16); the owner's own move into a sensitive folder isn't warned about (open question 15).
