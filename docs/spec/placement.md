# Placement spec: where a chat runs, moves both ways, and failover

The owner (2026-12-16): "we need to make that experience seamless and intelligent, like i think most things should be probably long running, but our agents should be smart enough to see that this is a long running task potentially, so let's move it over. and since these are all conversations, we should be able to move the chat to either one back and forth. the chat is the main thing, the code artifacts ideally are already persisted in git, and if they aren't that can be a step to port those over as well. maybe by default, both are synced and the remote one is the main one we interface with, and we default to local if the remote is down."

Goal: a chat runs on your server by default and keeps going when you close the laptop. You can move any chat to the other machine and back with one click, mid-reply if you like. Its code goes with it through git, and anything not yet committed is saved on a branch you can see first. If the server is down, the laptop carries on. The takeover is recorded at an exact event, and anything the server did after that point comes back as a branch you can see. Nothing is silently merged, and nothing is lost. desk notices work that will take a while and offers to move it. Moving it without asking is a setting only you can turn on.

The honest limit: if the server was alive but cut off, both machines may have worked on the chat at once. Their conversations stay apart, but anything either did outside desk (a push, a deploy, a message sent) happened for real, and may have happened twice. The branch lists every call the server made after the takeover, so you can see what it did.

Status: spec only, nothing built. Package letters run from **PA** to **PK**. Golden paths run from **G250** to **G269**. G190 was the requested start, but signin.md, hosted.md, yolo.md and branches.md already use G180 to G234, and two of them were renumbered while this was written, so this spec leaves a gap.

Read first: `docs/principles.md`, `CLAUDE.md`, `docs/spec/cloud.md` (decisions 1 to 11, FH, FI, FL, FM, FO, FP, and the "Incremental plan"), `docs/spec/branches.md` (the branch view), `docs/spec/workspace-change.md`, `docs/spec/chats.md` (boundaries, claims), `docs/spec/m3.md` (checkpoints, sandbox, `.env` protection), `docs/spec/m7.md` (worktrees, desk's own git), `docs/spec/quality.md` (levels), `docs/spec/new-thread.md` (`~/.desk/settings.json`), and on main `src/loop/reply.ts` (`resume`, `endOpenCalls`), `src/types.ts`.

## The idea in one picture

```
 laptop desk (gateway, failover)                         cloud-1 desk (primary: new chats run here)
   every shared thread's log  ◄──── events, both ways ────►  every shared thread's log
   workspace mirror (git)     ◄──── snapshots of its files    the files of the chats it runs
   moves: ──── home + files by git bundle ────►  and ◄──── home + files ────
   cloud-1 down for 2 min and you send:  takeover at event X, epoch n+1, runs here
   cloud-1 back:  its events after X  ──►  a branch "(cloud-1's branch)", never merged
```

## What "seamless" means here

Each item is a golden path below.

1. **New chats run on the main machine** with no choice to make. The laptop's tab shows them like any other.
2. **One click moves a chat** to the other machine or back: the header's "Move to …" button, or `/move cloud-1` and `/move here`. A chat with no files moves in about a second.
3. **Mid-reply moves** wait for the current step to end, then the reply carries on over there. A step is never split or run twice.
4. **Uncommitted work** is saved as a commit on a desk branch in your own repo before it travels. Your branch, index and files stay as they were. Secrets and big files stay behind unless you say otherwise.
5. **Server down:** your message runs on the laptop after two minutes, or at once if you click. It uses the server's files as of the last snapshot. When desk can't tell "down" from "cut off" (the box can't be reached and the provider says it's running, or this laptop is offline), it asks instead of guessing.
6. **Server back:** if it kept working after the takeover, its work shows as a branch beside the chat, with its own files on a git branch. Otherwise nothing shows. Later, the chat goes back home at its next idle moment.
7. **Long tasks are noticed.** A card offers the move with one click. Auto-move is an owner setting with a badge.

## Words

- **Home:** the one machine that runs a thread at a time (cloud.md decision 3). Only the home runs model calls and tools for it, so reply.ts there is the one owner of its reply state (invariant 4).
- **Primary:** the machine new chats run on by default. The owner picks it; with a server paired, that's the server.
- **Mirror:** another machine's full copy of a thread's log (cloud.md FI). It's read-only, and it forwards your commands to the home.
- **Epoch:** a thread's home number. Every event carries it. A move or takeover starts the next epoch on the new home. This is the fencing token: one writer per epoch. Only two things start an epoch: the target of a move, after the old home released the thread to it, and a takeover by the thread's gateway (below). So no two machines can start the same epoch, and epochs are never compared between rival claims.
- **Gateway:** the one laptop a server accepts moves and takeovers from. It's set at pairing (the first laptop paired) and shown in Settings, Machines. A second laptop can read and run the server's chats, and "Continue here" forks them, but it can't take one over or move one to itself (decision 8).
- **Takeover:** the gateway becomes the home without the old home's agreement. It's recorded by `thread.moved {epoch, from, upTo}`. `upTo` is `{id, originSeq}` of the old home's last event in this thread that the laptop holds, or `null` if it holds none from that epoch. Carrying `originSeq` means every copy can apply the stale rule without looking `upTo` up.
- **Stale events:** events the old home wrote in its epoch after `upTo` (the exact rule is in `epochs.ts`, below). They're never deleted. They make up the **takeover branch**.

## Decisions

1. **The chat is the unit, and its log is already everywhere.** Sync copies every shared thread to every paired machine (cloud.md FI). So a move doesn't copy the conversation. It changes the home, which means one epoch and two events, and it moves the files.
2. **The remote is the primary; the laptop is the gateway and the failover.** The browser still talks only to `127.0.0.1` on the laptop (cloud.md decision 1). "The remote is the main one" means it runs new chats, and its log is the truth for them. On the phone, FN reaches it directly.
3. **Code moves by git, always as a branch.** Uncommitted work becomes a real commit on `desk/<thread>`, so it's in git and you can see it. Arriving code is checked out only into desk's own worktree, never into your folder. Bringing it into your folder takes your click.
4. **Two machines can't tell "down" from "cut off".** There's no majority and no third party, so desk doesn't pretend to know. It fences by epoch: the takeover is one event at an exact place. Whatever the old home did after that place becomes a visible branch. Nothing is merged, and nothing is deleted. This is git's `--ff-only` stance: divergence is shown, not resolved for you.
5. **Only the laptop takes over, never the server.** A hub never writes to a laptop's thread (cloud.md decision 3). So failover runs one way, and a laptop thread whose laptop is off just waits. A server also never takes back a thread it released to the laptop; only the laptop finishes or undoes that move.
6. **Suggest by default; auto only if the owner says so.** Moving copies code to a provider's disk. So moving without asking is an owner setting, with a badge while it's on. A model, a peer chat or tool output can't turn it on (principle 6).
7. **Signals first, the model later.** Simple, readable signals (time, steps, a long command, "while I'm away") come first. The model's own judgement is an optional tool that can only suggest.
8. **One gateway laptop per server.** Laptops don't sync with each other, and nothing is relayed (cloud.md decision 10). If two laptops could both take over a server's chat, each would start the same epoch without seeing the other, and neither could ever learn of the other's version. So only the gateway takes over or receives a server's chats. Changing the gateway needs the old gateway linked and holding none of that server's chats. If the old one is gone, unpair it first (cloud.md FH); the server then refuses its link, so its later takeovers stay on that laptop as its own copy and never reach the server.
9. **Nothing that arrives runs by itself on the laptop.** A paired server is trusted with its own chats, but cloud.md promises a compromised one still can't run anything on the laptop. A takeover or a move to the laptop would break that if the laptop simply carried on from the server's events. So, on the laptop:
   - a `perm.rule` written by another machine doesn't apply; the laptop asks again;
   - after a takeover, a message the laptop didn't write that is still waiting for an answer isn't answered by itself: "cloud-1 hadn't answered this message. [Answer it here]";
   - a `thread.released {to: this laptop}` is accepted only for a move this laptop asked for. Otherwise the thread shows "cloud-1 offered to hand this chat here. [Accept]";
   - code from a server runs only in desk's worktree, with every command sandboxed, and only after the owner has allowed that server's code to run here once (open question 15);
   - a pinned tool this laptop doesn't have answers "not available on this machine". Paths come only from this laptop's own workspace list, never from another machine's events.

## What "both synced" means, per kind of data

| Data | Laptop to server | Server to laptop | When |
|---|---|---|---|
| Thread events of shared threads (every type, every origin) | yes | yes | continuously while linked (FI). Each machine sends only its own events. |
| Threads kept on one machine (FA3) | never | never | |
| Large values (blobs) | when a move needs them | **at once for threads homed on the primary** (changes FI commit 3's on-demand fetch), on demand for the rest | a takeover can't fetch from a server that's down |
| Workspace files | at a move | **snapshots**: the home's files after each checkpoint and at each reply's end, as git objects in a hidden mirror repo, never checked out (PC). Each snapshot names the event it was taken after, and the laptop points `refs/desk/<thread>` at it only once it holds that event. | so failover has files that match the conversation it continues, never files from steps it can't see |
| Live text while streaming | | for threads open in a tab (FL commit 2) | never stored |
| Outbox (commands waiting for a home) | the laptop's own table | | sent on reconnect, or run here on failover |
| Settings, permissions, packages, skills, credentials, machine events | never | never | each machine keeps its own (cloud.md decision 11; open question 8) |

So "synced" is exact for the conversation. For files it means "as of the last snapshot".

## The primary machine and where new chats start

- **The setting:** `placement.primary` in `~/.desk/settings.json` (new-thread.md's file), a machine id. When it's absent, the primary is this machine, as today.
- **When it's set:** after the first pairing, a card asks "Make cloud-1 your main machine? New chats will run there and keep going when this laptop is closed. cloud-1's provider can read what runs there." The default button is Yes. You can change it under Settings, Machines, Main machine.
- **Where a new chat runs** is decided by `defaultHome()`, a pure function in `src/placement/home.ts`:

  | Case | Runs on | Shown |
  |---|---|---|
  | The folder is "keep on this machine", or the thread is local-only | this laptop | nothing |
  | No primary, or the primary is this laptop | this laptop | nothing |
  | The primary is down (PB1) | this laptop | "cloud-1 is down, so this chat starts here" |
  | The primary already has this folder (same workspace id, FL commit 4), with every commit and change this laptop's folder has | the primary | nothing |
  | The primary has this folder, but this laptop's folder is ahead (new commits, or changes the primary lacks) | asks | "cloud-1's copy of ~/code/x is 3 commits and 2 changed files behind this laptop. [Send them] [Use cloud-1's copy] [Run here instead]". Send follows the move rules below. Without this, a new chat would quietly work on old code, or new files would quietly leave the laptop. |
  | The folder exists only on this laptop | the primary, after a one-time card for that folder (Increment 6), and this laptop until then | "Copy ~/code/x to cloud-1? 312 files, 4.1 MB. `.env` and 2 other files stay here. [Copy] [Run here instead]" |

- **The new-thread panel** (new-thread.md's caret) gains a "Run on" row, with the default preselected. One click on New thread uses `defaultHome()`.
- **The first copy of a folder asks once.** After you choose Copy, desk remembers it per workspace, and later chats there don't ask. `placement.askBeforeFirstCopy: false` turns the question off; it's owner-only, with a badge.

## Link health: how the laptop decides the server is down

FH already pings every 15 s and drops a link that's silent for 45 s. PB1 turns that into states that the UI and failover share. `linkHealth(samples, now)` is a pure function in `src/placement/health.ts`.

| State | Means | Shown |
|---|---|---|
| up | handshake done, a frame within 45 s | green dot |
| reconnecting | redialling, with backoff of 1, 2, 4, 8, 15, then 30 s | "reconnecting to cloud-1" |
| desk down | SSH reaches the box and its host key matches, but `desk sync --stdio` finds no running desk, for 3 dials over `failoverAfterSeconds` (120) of awake time | "cloud-1's desk isn't running since 10:42" |
| unreachable | at least 3 dials failed with a connection error over 120 s of awake time, while other hosts answer | "can't reach cloud-1 since 10:42" |
| this laptop is offline | every dial fails to resolve or route, and the provider can't be reached either | "this laptop is offline". **Never** fails over by itself: the server is most likely fine, and running here would fork every chat you touch. |
| refused | the dial got through but was refused: changed host key, unpinned key, wrong protocol major | a card with the reason; never fails over by itself |

- **"desk down" and "unreachable" are different facts.** When SSH works but desk doesn't answer, the box is reachable and desk on it isn't writing, so running here is safe; if desk restarts there, PB2 makes it wait for the epoch exchange first. When the box can't be reached at all, it may be working behind a cut, so only the provider's hint can make that automatic.
- **Awake time is counted by the 5 s timer itself.** Each tick adds the time since the last tick, capped at 10 s. So sleep, a clock set forward or back, and an NTP jump all count as at most 10 s. Without this, the first message after opening the lid would fail over before the link had a chance to redial.
- **Times shown are the laptop's.** "since 10:42" and "files as of 10:41" are when the laptop last heard from cloud-1 or received the snapshot, never a time read from cloud-1's clock.
- **The provider's hint.** While a machine is down, desk asks its provider package for `status()` at most once a minute: exe.dev's `ls --json`, or EC2's describe call. The answer is running, stopped, missing or unknown. It's only a hint, because a running VM doesn't prove desk is running on it. But it changes what failover does (below).
- 120 s matches the common reconnect grace: Claude Code backgrounds work after 2 minutes, and Remote Control reconnects by itself through short drops.

## Failover

### When it happens

Failover is decided per thread, and only when you act on one: you send a message, or you press "Run here". An idle thread nobody touches never moves. Only the gateway laptop fails over (decision 8); any other laptop offers "Continue here" instead. `failoverDecision()` is a pure function in `src/placement/failover.ts`. "Last known" is the state at the last event the laptop holds, which may be minutes old, so "idle" means "idle as far as the laptop knows".

The rows are read top to bottom; the first that matches wins.

| Link state | Thread, last known | `placement.failover` | Provider says | When you send |
|---|---|---|---|---|
| any | any | `off` | any | waits in the outbox, as in cloud.md FL commit 3 |
| any | any | `ask` | any | asks |
| this laptop is offline, or refused | any | any | any | asks; the card says cloud-1 is probably still working |
| desk down or unreachable | any, but a blob of this chat through `upTo` isn't on this laptop, or a chat with a folder has no snapshot here | any | any | asks: "Continue here" as a fork, use your own folder, or continue without files |
| desk down | idle | `idle` (default) or `always` | any | **runs here** once 120 s have passed, or at once if they have |
| unreachable | idle | `idle` or `always` | stopped or missing | **runs here** after 120 s |
| unreachable | idle | `idle` or `always` | running or unknown | asks |
| desk down or unreachable | a reply open | `always` | anything but running | runs here after 120 s |
| desk down or unreachable | a reply open | any | any | asks |

The waiting card sits on the outbox entry:

> cloud-1 isn't answering (since 10:42). This message runs here in 1:20, with cloud-1's files as of 10:41. [Run here now] [Wait for cloud-1]

The asking card:

> cloud-1 was running this chat when it went quiet at 10:42 (step 6: `bun test`). If it's still working, running here too makes two versions. Its work would come back as a branch, and nothing is lost. [Run here] [Wait for cloud-1]

When the provider says the VM is running, the card adds: "exe.dev says cloud-1 is running, so its desk may still be working." When an outbox entry was already sent and its answer never came back, the card adds: "This message may have reached cloud-1. If it did, cloud-1's answer comes back on its branch."

If the laptop holds cloud-1's `thread.released {to: this laptop}`, there's nothing to take over: the laptop finishes that move with an ordinary `thread.moved` (FO step 3), with no fork possible.

### What a takeover writes

**Files first, then the log.** desk checks out the files before it writes anything, so a takeover cut halfway (a crash, the lid closing) leaves either no takeover at all or a whole one:

1. **The files.** From the mirror: desk checks out the thread's snapshot (`refs/desk/<thread>`, which by PC's rule is never newer than the events the laptop holds) into `~/.local/share/desk/worktrees/<thread>/` on branch `desk/<thread>`, M7's layout, with desk's hardened git. With `source: "folder"` (your click), it's your own folder for that workspace id, and the card says "it may be behind cloud-1". With `"none"`, the chat continues with no folder, and file tools answer "this chat has no folder here". If the checkout fails, nothing is written and the card says why.
2. **One transaction on the laptop,** then published:
   1. `thread.moved {epoch, from: "cloud-1", upTo, reason: "failover", auto, workspace: {id, path, commit, asOf, source: "mirror" | "folder" | "none"}}`. `epoch` is one more than the highest epoch any event the laptop holds for this thread names, a `thread.released`'s target epoch included, so a move to a third machine cut halfway can't collide with it. `upTo` is `{id, originSeq}` (see Words). No clock is involved.
   2. **Work left open at `upTo` is closed,** as `resume()` closes it after a restart, through the same `endOpenCalls`:
      - each open call gets `tool.ended` with an error: "Not finished here: cloud-1 stopped answering before this call ended. If it finished there, its result is on cloud-1's branch.";
      - the execution gets `execution.ended {outcome: "cut", error: "cloud-1 went quiet; continued on this laptop"}`;
      - an open `perm.asked` gets `perm.answered {decision: "cancelled"}`.
   3. **Each outbox entry for the thread** becomes a `msg.user` with its own `clientId`, oldest first, and its row is deleted.
3. **Then `settle`,** which starts a reply only for a message this laptop wrote (step 2.3, or the open execution's own message if the laptop sent it). Anything else waiting is shown, not answered (decision 9).

The timeline shows the takeover where it happened, whether you clicked or it was automatic: "Continued on this laptop: cloud-1 wasn't answering (since 10:42). Files as of 10:41. If cloud-1 was still working, its work will come back as a branch." On a restart, a `thread.moved` whose worktree isn't at `workspace.commit` is checked out again before anything runs.

Child agents (M5a) of the chat don't fail over. Their calls in the root are closed as above, and whatever they report later lands on cloud-1's branch.

### The reply that was running on cloud-1

- **cloud-1 was really down** (crashed, stopped, deleted): nothing runs there. When it starts again, its `resume()` would carry on the open execution. So PB2 makes a hub wait: it resumes the interrupted executions of threads mirrored by its gateway only after that link has exchanged epochs, or after 2 minutes with no link. If it learns of the takeover, it resumes nothing in that thread. This delays a server's own interrupted work by up to 2 minutes after each restart while the laptop is closed; that's the price of never resuming a thread the laptop already took.
- **cloud-1 was alive but cut off:** it keeps working, and everything it writes in its epoch after `upTo` is stale. When the link comes back:
  1. Right after `hello`, the laptop sends a `superseded {thread, epoch}` frame for every thread it took over. A hub accepts it only from its gateway, and only with an epoch above its own for that thread. It's a hold, not a fact. The hub lets that thread's running execution finish the step it's in, as a mid-reply move does, then ends it and starts nothing more there. It keeps the hold in a small table until the real `thread.moved` arrives through normal sync. Sending it early matters, because FI's in-order sync might reach `thread.moved` only after a long backlog. The step isn't killed, because the laptop's "idle" may have been wrong: cloud-1 may be ten minutes into a build you wanted. You can still press Stop on the branch, which kills it at once.
  2. Once the hub holds `thread.moved` and has written anything after `upTo`, it writes the takeover branch's `thread.created`. Then, as the branch's own events, it closes whatever was left open there, as `resume()` does, with `execution.ended {outcome: "cut", error: "taken over by the laptop"}`. The branch doesn't continue by itself; its banner has [Continue it].
  3. Calls that ran on cloud-1 after `upTo` did run. Their effects are in cloud-1's files, which stay in cloud-1's folder for that chat and come back on the branch's git branch.
- **Either way,** the branch appears whenever cloud-1 wrote anything after `upTo`, even if that was a half step before a crash, so no stale event is ever invisible. If it wrote nothing, no branch appears.
- **The ingest fence lets stale events in.** cloud.md's fence accepts an event only from the home of the current epoch, and a refused event leaves a gap that stalls cloud-1's whole link. So the fence changes: an event from the home of an earlier epoch, in that epoch, is stored and is stale by the rule below. It never reaches the main line, so this lets a server add nothing to a chat it no longer runs. An event in an epoch its origin never held is still refused.
- **Messages sent to cloud-1 another way during the cut** (the phone through FN) are answered on cloud-1 and come back on its branch.

### When the server comes back: the branch

- **Which events are stale** is a pure rule in `src/placement/epochs.ts`: an event `e` is stale when the thread has a `thread.moved` with epoch `e.epoch + 1` and `from` equal to `e.origin`, and either its `upTo` is `null` or `e.originSeq` is greater than `upTo.originSeq`. It reads only the event and the thread's moves, never a clock or a cursor. A spoke's redaction has another origin, so it's never stale.
- **Every view of the main thread drops stale events,** so the laptop's next request extends its last one exactly, whether stale events have arrived yet or not (invariant 3). "Every view" includes the projections: the title, the running dot, the preview, unread and search show the main chat without them, and `resume()`'s `openExecutions` skips them, so a restart never "closes" cloud-1's stale work inside the laptop's thread. Search finds stale text under the branch.
- **The branch is a branches.md branch** with a fixed id, `hash(thread, staleEpoch, origin)`, as cloud.md FP commit 2 says. Its `thread.created` copies the root's system prompt and tools byte for byte, with `branch: {chat, from: thread, after, through: upTo.id, how: "takeover"}`.
  - Its view is three parts in a fixed order, joined, not sorted together: the main view through `upTo` (open work kept), then the stale events, then its own events. A sort by FA1's key would put the branch's own epoch-0 events before the inherited ones.
  - Within the second and third parts, every event was written by cloud-1, except a spoke's redaction, which takes no place in the order (cloud.md FA1). So every copy orders them by cloud-1's `originSeq` and agrees.
  - Its next request is exactly the request cloud-1 would have sent next, so its cache carries on too.
- **cloud-1 is the branch's home,** and the branch keeps cloud-1's folder for the chat, with the stale work's files in it. You can continue it there, archive it, or take its files.
- **What you see:**
  - In the thread, at `upTo`: "cloud-1 kept working after this chat moved here: 3 steps, 2 files changed. [Open its branch]". The marker lists the tool calls cloud-1 ran after `upTo` by name and command, so effects outside desk (a push, a deploy) are visible without opening the branch.
  - In the branch, a banner: "This is cloud-1's version after the laptop took over at 10:44. [Open the main chat]".
  - In the sidebar, the branch sits under the chat, as branches.md's tree shows any branch, with a cloud-1 badge and the title "<title> (cloud-1's branch)".
  - "Bring its files here" fetches cloud-1's snapshot as branch `desk/<branch id>`. Nothing is checked out.
  - "Send its last answer here" sends it to the main chat as a peer message (chats.md). It arrives inside a `tool_result`, never as your words.
  - Conversations are never merged. Two model histories can't be combined without editing one, and history is append-only.

### Going home again

- **`placement.returnHome: "auto"`** (default): a thread that came to the laptop by failover, not one you moved yourself, moves back by an ordinary move. That happens at its next idle moment once the primary has been up for 5 minutes. The 5 minutes keep a flapping link from moving it back and forth. If it's mid-reply when cloud-1 comes back, the long-task card offers the move at the end of the step, since the reason for going home is to keep going when the laptop closes.
- The files travel as for any move: the laptop's worktree branch, bundled. The timeline says "Back on cloud-1".
- **It asks instead of moving by itself** when the chat's folder is your own folder (`source: "folder"`), since the save step would carry your other uncommitted work too, or when the move card would show anything (held-back files, untracked files desk didn't write).
- **On cloud-1, the returning chat gets a fresh worktree** from the laptop's bundle. It never reuses cloud-1's old folder for the chat, which the takeover branch keeps. Otherwise the main chat would quietly pick up the branch's file changes, a merge nobody asked for.
- **`"ask"`** shows a card in the thread instead.
- A takeover branch, if any, stays a separate thread.

## Moving a chat, both ways

### What moves

- **The home:** cloud.md FO's three steps, `thread.moving`, then `thread.released`, then `thread.moved`, at epoch n+1.
- **The files,** by git, as below.
- **File claims** on the old machine are released (FO commit 4).
- **What stays:** running processes (a dev server, a watcher), ignored folders (`node_modules`, `dist`), and anything held back. The move card lists them. On the new machine, a workspace's setup script is offered, never run by itself (FO commit 3).
- **What needs no moving:** the conversation, pending peer messages and approvals already answered. They're all events, already on both machines. The new home releases waiting peer messages as any home does.
- **Child agents (M5a)** run on their root's machine. A chat with running children moves when they end.

### Between turns, or at the end of a step

- **Idle:** FO as written. A chat with no folder moves in about a second.
- **While a reply runs (new, PG):** Move appends `thread.moving {to, atStepEnd: true}`. The reply finishes the step it's in: the model's turn and that turn's tool calls. Then it ends with `execution.ended {outcome: "cut", error: "moving to cloud-1"}`. FO's steps follow. The new home then runs `settle`, which continues from the step's results, as `resume()` does after a restart. Nothing runs twice, and the next request extends the last.
  - A step waiting on an approval card keeps waiting. The move happens after your answer, or after Stop.
  - **Cancel move** shows while it waits for the step and while files are sent. Until `thread.released`, it appends `thread.move_failed {reason: "cancelled"}`.
  - **If the move fails or is cancelled** after the reply was cut, the old home runs `settle` itself, so the reply carries on here from the same step. A cut reply is never left with no machine to continue it.
  - **If the old home restarts** while a `thread.moving` has no `thread.released` or `thread.move_failed` after it, `resume()` closes the execution as usual but doesn't settle that thread: the move resumes from the step it reached (FO), and the thread settles on whichever machine ends up its home.
  - **Changes made during the step** are part of the files that travel, because the save step runs after the step ends.
  - reply.ts gains one check at the end of a step that calls into `src/placement/step-end.ts`. reply.ts is at 478 lines, so this lands after branches.md's TA3 moves `runCall` and `checkpoint` out.
- **The model cache:** when both machines use the same model account, the cache should carry over. Whether it does across machines is in "Checked". With different accounts (the laptop's key against cloud-1's keyless access), the first reply there writes the prefix again at 1.25 times the input price. The card shows the token count.

### The files, by git

`planFiles()` in `src/placement/files.ts` is pure. It takes `git status --porcelain=v2 -z`, the file sizes and the target's known commits, and returns what travels, what's held back and why, and the byte count. It runs the same way in both directions, so a server's `.env` doesn't come to the laptop either.

| The folder | What desk does | You see |
|---|---|---|
| Clean git tree; the target has the commit | Nothing to send. The target checks out that commit. | nothing |
| Clean; the target lacks some commits | `git bundle` of only the missing commits, against the tips the target reports | "sending 3 commits (1.2 MB)" |
| Clean, the branch is pushed, and the workspace allows push (`placement.git.fetch`, open question 12) | The target fetches from the upstream with its own credentials | "fetching from origin" |
| Uncommitted changes or new files | **The save step:** a commit of tracked and untracked files, never ignored ones and never held-back ones (so a `.env` that isn't ignored isn't committed into your repo either). It's made through a temporary index (`GIT_INDEX_FILE`, `write-tree`, `commit-tree`), then `update-ref refs/heads/desk/<thread>`. Then a bundle. | The card lists the files and the branch name. Your branch, index and working files are untouched. `git branch` shows `desk/<thread>`. |
| An untracked file this chat's tools didn't write (yours, or there before the chat) | Travels, but always shows the card, even when the move would otherwise skip it. Files the chat's own tools wrote are known from its checkpoints and travel without asking. | listed under "your files that will travel" |
| Not a git repo | The thread's latest checkpoint snapshot, minus held-back files, as a commit in a fresh bundle | "this folder isn't a git repo; desk sends a snapshot" |
| A file matching the never-send list | Held back | listed with "matches .env*", with "Send anyway" |
| A changed or new text file whose content looks like a key | Held back | "looks like it holds a key (AKIA…)", with "Send anyway" |
| A new file over `maxFileMB` (5) | Held back | listed with its size, with "Send anyway" |
| More than `maxMoveMB` (100) in all | Asks | the size |
| A never-send file is committed in the history being sent | It can't be cut out of a commit | "`.env` is committed in this repo, so it travels with its history. [Move anyway] [Cancel]" |
| Submodules and LFS objects | Not sent in the first version | listed |

- **The never-send list** (`src/placement/secrets.ts`, one readable list), by name, in any letter case:
  - `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keystore`;
  - `id_rsa*`, `id_ed25519*`, `.ssh/`, `.aws/`;
  - `.npmrc`, `.pypirc`, `.netrc`, `.git-credentials`, `credentials*.json`, `*.tfstate`;
  - `*.env`, `*.tfvars`, `.kube/`, `kubeconfig*`, `.docker/config.json`, `.gnupg/`, `service-account*.json`.
- **The content scan** runs on changed and new files under 1 MB, and on files added or changed in the commits new to the target, up to 20 MB read in all. It looks for:
  - `-----BEGIN … PRIVATE KEY-----`;
  - `AKIA[0-9A-Z]{16}`;
  - `sk-ant-`, `sk-proj-`, `ghp_`, `github_pat_`, `glpat-`, `xox[abprs]-`, `AIza`, `sk_live_`.
- **The honest limit:** a key can't be cut out of a commit that's already made. A hit in a commit being sent shows "[Move anyway] [Cancel]", like a committed `.env`. Names are checked across all the history being sent; contents only up to the 20 MB budget, and past it the card says "12 MB of history wasn't scanned". A folder's first copy sends its whole history, so that's where the budget runs out.
- **Symlinks travel as links,** never followed, so a link to `~/.aws/credentials` sends a path, not the key.
- **The save branch is in your repo.** `git push --all`, or a tool that pushes every branch, would publish `desk/<thread>` with the untracked files in it. The card says so the first time, and Settings, Machines lists every `desk/` branch with Delete.
- **"Send anyway"** is your click for that file and that move. Settings, Machines can remember it per workspace (`placement.sendAnyway`). Remembering a built-in pattern shows a badge. Only the owner's routes write it, and `~/.desk` is hidden from the model.
- **Branch names:** `desk/<thread>` belongs to desk. If it exists and isn't an ancestor of the new commit, desk uses `desk/<thread>-2` and doesn't force-push or reset anything.
- **Desk's git** runs through the hardened runner that checkpoints and M7 use: no global or system config, hooks and fsmonitor off, filters off, and a size cap on fetched bundles. So no new spawn site is added. If one turns out to be needed, it's a guard-rail change for the owner.
- **On arrival, in either direction,** the target fetches the bundle and checks out `desk/<thread>` in `~/.local/share/desk/worktrees/<thread>/`. That becomes the thread's folder there.
  - On the laptop, "Use this in my folder" merges `desk/<thread>` into your current branch with `--ff-only`. It's offered only when your folder is clean and the merge is a fast-forward, and it's your click.
  - Nothing from a server is ever checked out into your folder by itself (cloud.md decision 11).
  - The chat does run on the server's code in desk's worktree: its commands run tests and scripts the server wrote. That is a change to cloud.md decision 11, so it's listed below, and it's bounded by decision 9: sandboxed commands, the laptop's own permission rules, and a one-time yes per server.

### The move card

- **When it's skipped:** if nothing is held back, no untracked file the chat didn't write would travel, no commit being sent tripped the scan, and the folder has been copied to that machine before, Move moves with no dialog. The timeline then lists what travelled: "Moved to cloud-1 with 3 changed files (desk/t-4f2a). [What travelled]".
- **Otherwise it shows:**
  - "Move to cloud-1";
  - what travels (the chat; 3 changed and 1 new file, saved as `desk/t-4f2a`);
  - what stays (`.env`, `node_modules`, a 40 MB `data.csv`), each with "Send anyway";
  - for a mid-reply move, "moves when step 6 ends";
  - the cache note when the accounts differ;
  - the quality checks the target lacks (quality.md's detection on the target, for example "cloud-1 has no eslint");
  - [Move] [Cancel].
- **Refused, with the reason:**
  - a "keep on this machine" folder or a local-only thread: "This chat's folder stays on this laptop";
  - a peer-started execution: "Only the owner's own messages can move this chat", workspace-change's `OWNER_ONLY` rule;
  - a target that's down;
  - a server's chat on a laptop that isn't that server's gateway: "laptop-a is cloud-1's gateway. [Continue here] makes a branch on this laptop".

### Every state in between, and the way out

Each of these survives a restart on either side, because each is an event or a row, and each shows in the thread header.

| State | Recorded as | You see | Ways out |
|---|---|---|---|
| Waiting for the step to end before moving | `thread.moving {atStepEnd}` | "moves to cloud-1 when step 6 ends" | Cancel move; Stop |
| Sending files | `thread.moving` | "moving to cloud-1: sending 1.2 MB" | Cancel move (writes `thread.move_failed`, and the reply carries on here) |
| Released, the new home hasn't taken it | `thread.released` with no `thread.moved` | "moving to cloud-1, waiting for it" on both sides | it finishes when the link returns; or, on the laptop, Cancel move, which is a takeover at the next epoch |
| Message waiting for a down server | laptop's `outbox` row | the waiting or asking card | Run here now; Wait; Cancel (until sent) |
| Taken over, cloud-1 not told yet | laptop's `thread.moved` | "Runs on this laptop (cloud-1 isn't answering)" | Move back once cloud-1 is up |
| cloud-1 told, its step still finishing | hub's hold row | on the branch, once it exists: "finishing step 6 after the takeover" | Stop on the branch |
| Snapshot received but its event isn't here yet | parked in the mirror, ref not moved | nothing; the card's "files as of" stays at the last usable one | moves on when the event arrives |
| Save branch left by a move that failed | `desk/<thread>` in your repo, and `thread.move_failed` | "desk/t-4f2a was made for a move that didn't finish. [Delete branch]" | reused by the next try, or deleted |

## Spotting long-running work

This applies to chats whose home isn't the primary: chats started on the laptop by choice or after a failover, while the primary is up. With the server as primary, most chats are already there.

### Signals

`longRunningSignals()` in `src/placement/signals.ts` is pure. A 5 s timer per running execution feeds it counters kept from published events, never a read of the history (invariant 5).

| Signal | Fires when | Kind |
|---|---|---|
| `away` | The owner message that started the reply contains an away phrase: "while I'm away", "overnight", "keep going", "keep working", "in the background", "when I'm back", "take your time". The list is readable and the owner can add to it. | upfront |
| `level` | The chat's quality level is `thorough` or `max` (full suites, reviewers, 600 s check budgets). This halves the time thresholds below. | upfront, weak |
| `elapsed` | The reply has run for `suggestAfterSeconds` (120) | reactive |
| `steps` | The reply has taken `suggestAfterSteps` (15) steps | reactive |
| `command` | One command has run for 60 s, or 20 s if it's a build, install, test, migration or container command: `npm`, `pnpm`, `yarn` and `bun` install, test and build; `pytest`, `jest`, `vitest`, `cargo build` and `cargo test`, `go test`, `make`, `gradle`, `mvn`; `docker build` and `docker compose up`; `terraform plan` and `terraform apply`; `prisma migrate`, `alembic upgrade`, `rails db:migrate` | reactive |
| `model` | The model called `suggest_move` (PJ, optional) | upfront |

No tool predicts a task's length from the repo or the plan, so desk doesn't either. It pairs one cheap upfront guess with a reactive trigger. The first signal shows the card once per reply.

### The card

> **This may take a while.** Running 2 min 14 s, 18 steps; `bun test` has run for 75 s. Move it to cloud-1, so it keeps going if you close this laptop? It moves when the current step ends.
> Moves: this chat, and 3 changed files (saved as `desk/t-4f2a`). Stays here: `.env`, `node_modules`.
> [Move to cloud-1] [Not now] [Don't ask in this chat]

- With the model's signal, it adds: The model says: "<reason>". That's model text, capped at 200 characters and rendered as plain text.
- The card is `placement.suggested {to, signals, executionId}` in the thread. Each answer is `placement.answered {suggestion, answer: "move" | "not_now" | "never_here"}`. So a reload shows the same card or none, and "Don't ask in this chat" lasts. The request builder ignores both events, and branches don't inherit them.

### Auto-move and its limits

`placement.autoMove: true` replaces the card with the move itself, at a step end. The timeline says "Moved to cloud-1 by itself: running 2 min 14 s. 3 changed files went (desk/t-4f2a). [What travelled] [Bring back] [Turn off auto-move]". The status bar shows an "auto-move on" badge while the setting is on. Only the owner turns it on, in Settings.

It never acts:
- on a signal from the model, unless `placement.autoMoveOnModelSuggestion` is also on (off by default);
- in a peer-started execution;
- toward a machine that isn't up, or has been up for less than 5 minutes;
- on a "keep on this machine" folder or a local-only thread;
- for a folder's first copy to that machine (that always asks, unless `askBeforeFirstCopy` is off);
- when the move card would show anything (a held-back file, an untracked file the chat didn't write, a scan hit in history, over `maxMoveMB`): the card shows instead;
- more than once per reply;
- back to the laptop. Only failover and you move a chat to the laptop. Returning home after a failover is separate (`returnHome`).

### The model's judgement (optional, PJ)

`suggest_move({reason: string (1..200), minutes?: number})` is a tool pinned in new chats only (invariant 2):
- Its description: "Suggest moving this chat to the owner's main machine when the task will take more than a few minutes or should go on while the owner is away. The owner decides; keep working."
- It returns at once with "Suggested; the owner sees a card. Carry on."
- It's never offered in peer-started executions or children, and a chat already on the primary gets "This chat already runs on the main machine."
- It can only raise the card (or an auto-move, if the owner allowed model suggestions). It never moves anything itself.

## Settings

```jsonc
// ~/.desk/settings.json, the "placement" section. Every field is optional.
{
  "placement": {
    "primary": "cloud-1",             // where new chats run; absent: this machine
    "failover": "idle",               // "off" | "ask" | "idle" | "always"
    "failoverAfterSeconds": 120,
    "returnHome": "auto",             // "auto" | "ask"
    "suggest": true,
    "suggestAfterSeconds": 120,
    "suggestAfterSteps": 15,
    "autoMove": false,                // badge while on
    "autoMoveOnModelSuggestion": false,
    "askBeforeFirstCopy": true,       // badge while off
    "maxFileMB": 5,
    "maxMoveMB": 100,
    "mirror": {},                     // per workspace id: false stops its snapshots coming here
    "neverSend": [],                  // extra patterns, added to the built-in list
    "sendAnyway": {},                 // per workspace id: paths the owner allowed; a built-in pattern here shows a badge
    "git": { "fetch": false }         // let a machine fetch from the upstream instead of a bundle
  }
}
```

The `placement` section is validated with zod in `src/placement/settings.ts`. Unknown keys are kept, as NA does. Settings, Machines shows each field with its effective value.

## Cost and privacy

- **The provider can read everything on the primary:** every chat that runs there, the files you copy, and the copies of every shared thread (cloud.md decision 9). The "main machine" card says so. Folders kept on this machine and local-only threads never go there, and no setting or signal moves them.
- **Snapshots bring server code to the laptop's disk** as git objects in `~/.desk/mirrors/<workspace id>.git`, a hidden path. They're never checked out or run, except on a takeover or a bring-back, and then only into desk's worktree, where commands are sandboxed (decision 9). Each bundle is size-capped, and ingest pauses with FI's disk card when free space runs low.
- **Secrets** stay behind in both directions (the never-send list, the content scan), with the honest limit that committed history travels as it is.
- **Tokens:**
  - A move between machines on different model accounts rewrites the prompt cache once (1.25 times the input price on the cached tokens), and the card shows the count.
  - A takeover branch means both machines spent tokens on one task. Each thread's usage line shows its own.
  - The signals cost nothing.
  - `suggest_move` adds about 80 tokens to the pinned tools, read from cache after the first request.
- **The server's bill** is flat (exe.dev $15/mo, EC2 about $17.50/mo, from cloud.md). exe.dev shares 2 vCPU among your VMs, so a long build may run slower there than on the laptop. The card never claims "faster", only "keeps going when you close the laptop".
- **Network:** snapshots are incremental bundles, a few KB per step for most edits. A folder's first copy is the big one, and over `maxMoveMB` it asks. While a machine is down, provider status calls run at most once a minute.

## Changes this spec asks of other specs

None of these files is edited here. Each change is made when its package is built, with the owner's yes.

| Spec | Part | Change | Why |
|---|---|---|---|
| cloud.md | FM commit 1 | "Run on" defaults to the primary (`defaultHome`), not the last choice | The owner: the server is the main one |
| cloud.md | FI commit 3 | Blobs of threads homed on the primary are fetched at once, not on demand | A takeover can't fetch from a server that's down |
| cloud.md | FO commit 2 | A move may also happen at the end of a step (`atStepEnd`) | Long tasks are spotted mid-reply |
| cloud.md | FO commit 3 | Uncommitted work is saved on a real branch, `desk/<thread>`, instead of an unreferenced ghost commit. The never-send list and the content scan apply both ways. | The owner: code persisted in git, as a visible step |
| cloud.md | FO commit 4 | The arriving branch is checked out into desk's own worktree, so the chat can go on. Your folder is never touched. | FO left open where a returned chat runs |
| cloud.md | FP commit 2 | Takeover may be automatic for idle threads (`failover: "idle"`). The fork is a branches.md branch with `how: "takeover"`, homed on the old home, which writes its `thread.created`. | The owner: "default to local if the remote is down" |
| branches.md | `forkPrefix` | `how: "takeover"` keeps open work through `upTo` (step 4 doesn't apply) and adds the stale events | The branch must be a whole conversation that the old home can continue |
| branches.md | `branchView` | The view is the inherited prefix, then the branch's own events, joined in that order, not sorted together by cursor or by FA1's key | Cursors differ per machine, and FA1's key puts epoch first, which would sort a new branch's epoch-0 events before inherited later-epoch ones |
| cloud.md | FI commit 2, the fence | An event from the home of an earlier epoch, in that epoch, is stored and marked stale, not refused | A refused event leaves a gap that stalls the whole link, and the branch needs those events on every copy |
| cloud.md | FO commit 2 | "Cancel move" after `thread.released` is done by the laptop only; a server never takes back a thread it released | A server taking back would be a hub takeover (decision 5) |
| cloud.md | decision 11 | A chat that moves or fails over to the laptop runs in desk's worktree on the server's code, sandboxed, after a one-time yes per server | The owner asked for chats to move both ways |
| cloud.md | FH | Each server records one gateway laptop; only it may send `superseded`, take over, or receive a move | Two laptops can't see each other's takeovers (decision 8) |
| m3.md / asks | permission rules | On the laptop, a `perm.rule` written by another machine doesn't apply. This is a permissions change, so a guard rail: the owner signs it. | A compromised server could otherwise write "Always allow" and then hand the chat to the laptop |
| reply.ts | `resume()` | `openExecutions` skips stale events and threads mid-move | So a restart never closes another machine's stale work in this thread, or continues a reply that is moving |
| workspace-change.md | `currentWorkspace` | `thread.moved.workspace.path` sets the folder on the new home | Paths differ per machine |
| new-thread.md | "Later" | The "Run on" row in the panel (PA2) | Listed there already |

## How this lands in cloud.md's increments

cloud.md's Incremental plan ends at Increment 5 and says C5 and C6 follow unchanged. This spec splits C5 into Increments 6 and 7, and adds 8.

| Increment | You get | Packages | Needs |
|---|---|---|---|
| 3: sync (cloud.md) | nothing new from placement | | |
| 5: run on the other machine (cloud.md) | new chats run on the main machine; link health in the status bar | PA, PB1 (with FL, FM) | Increment 3 |
| 6: moves, both ways | Move to and back, mid-reply too; code by git with the save step; a folder's first copy | FO, FP commit 1, PF, PG, PK | 5 |
| 7: failover | snapshots on the laptop; automatic takeover; the takeover branch; going home | PC, PB2, PD, PE, FP commits 2 and 3 | 6 |
| 8: long tasks | signals and the card; auto-move; the model's suggestion | PH, PI, PJ | 6 (not 7) |

In Increment 5, before copies exist, `defaultHome` picks the primary only for folders it already has. For other folders it picks this laptop and says "cloud-1 doesn't have this folder yet".

## The desk invariants, checked

| Invariant | How it holds |
|---|---|
| 1. The log is the truth | Moves, takeovers, suggestions and answers are events. Link health, the outbox and the hub's hold table are requests and state, not facts, as cloud.md's outbox is. |
| 2. Append-only | Stale events are never deleted. They're read into the branch and left out of the main view by a pure rule. The save step adds a git commit, never rewrites one. Pinned tools change only for new chats (PJ). |
| 3. The pure builder, and request N a prefix of N+1 | Takeover and step-end moves close open work exactly as `resume()` does. The main view drops stale events whenever they arrive. The branch's first request equals the old home's next one. A takeover never runs with a blob missing, so it never sends an old message with different bytes. The stale rule reads no clock, so clock skew can't move the cut. Simulator tests check all of these. |
| 4. One owner of reply state | One home per epoch, and only a move's target or the gateway can start one. The honest part: during a cut, cloud-1's reply.ts and the laptop's both write to the same thread id, each believing it's the home. It holds per copy, not across the cut: every view of the main thread is built from one home's events per epoch, and cloud-1's writes are given to the branch, a thread of its own, by a pure rule once the cut heals. The laptop never computes running state for a thread it doesn't home, and stale events never count as running. |
| 5. Nothing growing with history on the request path | Health is per link. Signals are counters fed by published events. The stale rule is one pass over a view already built. The `superseded` frame lists only threads taken over. |
| 6. Security | The browser still talks only to the laptop. A hub can't take over or hold a laptop thread, push a chat onto the laptop, or make its permission rules count there. Moving needs the owner. Secrets stay behind, and untracked files you wrote always show before they go. Arriving code goes only into desk's worktree, checked out with hardened git, and runs only sandboxed after a one-time yes per server. |

## Packages

Each commit holds at most 150 lines of code and 150 of tests, with tests and typecheck green. Sizes are estimates, to re-plan before each wave. Everything lives in `src/placement/` (and `src/web/packages/placement/`), registered through one list, and reaches other features only through their exported functions.

### PA: the primary and where new chats start (2 commits, Increment 5)

- **PA1:** `src/placement/settings.ts` (the section, with zod), `src/placement/home.ts` (`defaultHome`), and `postThread` using it when the body names no machine. About 90 lines of code, 110 of tests.
  - Tests: each row of the table; a keep-here folder never goes to the primary; a down primary gives this laptop with the reason; no settings file behaves as today.
- **PA2:** the "Run on" row in the new-thread panel, the "main machine" card after pairing, Settings, Machines' Main machine choice, and the header's "Runs on cloud-1". About 120 and 100.
  - Tests: one click starts on the primary; the panel posts the chosen machine; the card writes `primary` only on Yes.

### PB: link health and the hold (2 commits)

- **PB1 (Increment 5):** `src/placement/health.ts`, `linkHealth` with sleep detection and failure kinds; the provider hint, at most once a minute; the status bar and header states. About 100 and 120.
  - Tests: a 40-minute sleep adds at most 10 s of awake time; a clock set back an hour does too; SSH that connects with no desk gives `desk down`; 3 failed connections over 120 awake seconds give `unreachable`; every host failing gives `offline`; a changed host key gives `refused`, never down; the hint is asked at most once a minute.
- **PB2 (Increment 7):** the `superseded` frame after `hello` (gateway only), the hub's `held_threads` table, ending the running execution at its step's end and refusing new starts, and the hub's startup `resume()` waiting for the epoch exchange or 2 minutes. The waiting logic lives in `src/placement/`, plus one line in reply.ts. About 120 and 140.
  - Tests: a hub ignores `superseded` from another hub, from a laptop that isn't its gateway, and with an epoch not above its own; a held thread finishes its step, runs no further call, and starts no new execution; Stop on the branch kills at once; a hub restarted with a superseded thread resumes nothing in it; with no link for 2 minutes it resumes.

### PC: the workspace mirror (3 commits, Increment 7)

- **PC1:** at each checkpoint and each reply's end on a primary-homed thread, the home makes a snapshot commit of the folder (PF1's rules, so held-back files are left out) in `~/.desk/mirrors/<workspace id>.git`, ref `refs/desk/<thread>`. About 120 and 120.
- **PC2:** incremental bundles over the link against the tips the laptop acknowledged; ingest with hardened git and a size cap; one bundle in flight per workspace, coalescing. About 130 and 140.
- **PC3:** keep only the newest snapshot per thread, plus a disk total in Settings, Machines; the `mirror` switch per workspace. About 60 and 60.
- **Tests:** a `.env` and a fake key never reach the mirror; a bundle missing its base asks for a full one; a hooks folder or `.gitattributes` filter in a bundle runs nothing; a cut link resumes from the last acknowledged tip; a snapshot that arrives before its event is parked, and the ref moves only once the event is here.
- PC1 also records the snapshot's event id, and PC3 keeps a parked snapshot beside the newest usable one, so "newest only" becomes "newest usable, plus at most one parked".

### PD: failover (4 commits, Increment 7)

- **PD1:** `src/placement/failover.ts` (`failoverDecision`), and the waiting and asking cards on outbox entries, with the countdown. About 100 and 140.
  - Tests: each row of the decision table, in order; offline never runs here by itself; a missing blob asks; a laptop that isn't the gateway gets "Continue here"; "Run here now" skips the wait.
- **PD2:** the takeover's writes: `thread.moved` with its reason, workspace, epoch rule and `upTo {id, originSeq}`, closing open work through reply's `endOpenCalls` (exposed as `replies.takeOver(thread, upTo)`), outbox entries becoming `msg.user` with their `clientId`, then `settle` for this laptop's own messages only. About 130 and 150; re-plan into two if it grows.
  - Tests: the next request extends the last one before the takeover; an open call gets its error result and every `tool_use` stays paired; an outbox entry delivered here never appears twice here; a waiting message cloud-1 wrote isn't answered by itself; a held `thread.released` to a third machine makes the takeover's epoch skip past it; a held `thread.released` to this laptop finishes the move instead.
- **PD3:** files for the takeover, checked out before PD2 writes anything: the snapshot into desk's worktree; "use my folder" and "no files"; re-checkout after a restart; workspace-change's fold reading `thread.moved.workspace`. About 110 and 120.
  - Tests: a crash between checkout and the transaction leaves no takeover; a crash after it re-checks out the worktree before the reply starts.
- **PD4:** going home: `returnHome` auto and ask, 5 minutes of stable link, the next idle moment, an ordinary move into a fresh worktree on the primary. About 90 and 120.
  - Tests: a link that flaps every minute never moves the thread back; a thread you moved yourself never returns by itself; a chat in your own folder asks; the returning chat never reuses the branch's folder.

### PE: the takeover branch (3 commits, Increment 7)

- **PE1:** `src/placement/epochs.ts` (`isStale`); the ingest fence storing past-epoch events from that epoch's home; the main view and the thread's projections leaving them out, through the thread cache's `viewOf`; `openExecutions` skipping them; the old home, on learning it's superseded and having written after `upTo`, writing the branch's `thread.created` and closing its open work. About 130 and 150; the fence change is cloud.md's file, so it may land with FI instead.
  - Tests: `upTo: null` makes the whole epoch stale; an event of an epoch its origin never held is refused; a clock 3 hours off on either side changes nothing; a restart on the laptop closes nothing stale; a stale rename doesn't retitle the main chat.
- **PE2:** branches.md's `forkPrefix` with `how: "takeover"`; the branch's three-part view, joined in order. About 80 and 150.
  - Tests in FI's simulator: a split where both sides write gives the same branch id and the same views on every copy; the branch's first request equals the stale line's next one byte for byte; the main thread's request is the same before and after stale events arrive; a crash after half a step still gives a branch; nothing is lost.
- **PE3:** the UI: the marker at `upTo`, the branch's banner, the sidebar entry, "Bring its files here" and "Send its last answer here". About 130 and 100.

### PF: code moves by git (3 commits, Increment 6)

- **PF1:** `src/placement/files.ts` (`planFiles`) and `src/placement/secrets.ts` (the list and the scan). About 140 and 150.
  - Tests: every row of the files table; a `.ENV.local` and a `prod.env` are held back; a 6 MB new file is held back; `AKIA` plus 16 characters in a new file is caught, and in an unpushed commit too; a committed `.env` gives the "travels with its history" answer; an untracked file the chat didn't write shows the card; a symlink to `~/.aws/credentials` sends only its path.
- **PF2:** the save step on `desk/<thread>` through a temporary index; the non-git snapshot; bundles against the target's tips; the optional fetch. All through the hardened runner. About 130 and 140.
  - Tests: after the save step, `HEAD`, the index and `git status` are as before; ignored and held-back files aren't in the save commit; an existing unrelated `desk/<thread>` gives `-2`; no hook runs.
- **PF3:** arrival into desk's worktree in either direction, "Use this in my folder" (`--ff-only`, clean folder only), and the list of what didn't travel. About 130 and 140.

### PG: moves in the loop and the UI (2 commits, Increment 6)

- **PG1:** `thread.moving.atStepEnd`; `src/placement/step-end.ts`; one call at the end of a step in reply.ts; `settle` on the new home after `thread.moved`. About 80 and 140.
  - Tests: a move pressed during step 2 of 5 runs steps 3 to 5 on the new home; no call runs twice; the prefix property holds; a step waiting on an approval moves only after the answer; Cancel during the step, and a target that goes down while files are sent, both carry the reply on here; a restart mid-move resumes the move, not the reply.
- **PG2:** the header's "Move to …", `/move <machine|here>` (workspace-change's `slash` contribution), and the move card. About 140 and 120.
  - Tests: `/move here` posts no message; the card lists held-back files with "Send anyway"; a peer-started execution can't move; a keep-here folder shows the reason.

### PH: long-running signals and the card (2 commits, Increment 8)

- **PH1:** `src/placement/signals.ts`, the 5 s watcher on non-primary homes, `placement.suggested` and `placement.answered`. About 120 and 150.
  - Tests: each signal at its threshold; `level: thorough` halves the times; one card per reply; "never here" lasts across a restart; the watcher reads no history.
- **PH2:** the card renderer and its three buttons. About 100 and 90.

### PI: auto-move (1 commit, Increment 8)

- `mayAutoMove()` with every limit, the badge, the timeline notice with Bring back. About 90 and 130.
  - Tests: each limit stops it; a model signal moves nothing unless both settings are on; the badge shows while it's on.

### PJ: the model's `suggest_move` (1 commit, Increment 8, optional)

- The tool, its registry entry, and its refusals (peer, child, already on the primary). About 70 and 100.

### PK: the gateway and what may run on arrival (2 commits, Increment 6)

- **PK1:** the gateway record on each server, set at pairing and sent in `hello`; a non-gateway laptop's Move and takeover refused with "Continue here"; changing the gateway (old one linked and holding none of that server's chats, or unpaired). About 90 and 120.
  - Tests: a second laptop can't take over or receive a move; changing the gateway is refused while the old one holds a chat.
- **PK2 (on an `owner/` branch, signed, since it touches permissions):** on the laptop, `perm.rule` from another machine doesn't apply; a `thread.released` to this laptop that it didn't ask for waits for [Accept]; the one-time "let cloud-1's code run here" yes, per server. About 80 and 130.
  - Tests: a hub-written "Always allow" doesn't skip an ask after a move here; an unasked release isn't taken; with no yes, a takeover with files asks.

## Build order

| Wave | Packages | Needs |
|---|---|---|
| with Increment 5 | PA, PB1 | FL, FM |
| Increment 6 | PK1 and PF1, then PF2, PG1 and PK2 in parallel, then PF3 and PG2 | FO, FP commit 1 |
| Increment 7 | PC, PB2, then PD1 to PD3, then PE, then PD4 | Increment 6, FP commits 2 and 3 |
| Increment 8 | PH, then PI and PJ in parallel | Increment 6 |

## Golden paths

Added to `docs/uat/golden-path.md` as each package lands. A real exe.dev box, cloud-1, is paired with the laptop. The scratch folder `~/ws-p` is a git repo with `.env` holding `FAKE=1`.

| Id | Pkg | Do | Expect |
|---|---|---|---|
| G250 | PA | Pair cloud-1, then click New thread once. | The card asks to make cloud-1 the main machine and says its provider can read what runs there. After Yes, the new chat's header says "Runs on cloud-1", and the caret panel shows Run on: cloud-1. |
| G251 | PA, PF | Start a chat on cloud-1 in `~/ws-p`, which only the laptop has. Then start a second chat there. | The first asks once to copy the folder, with the count and size, and says `.env` stays. After Copy, `ls -a` on cloud-1 shows the files and no `.env`. The second chat doesn't ask. |
| G252 | PF, PG | In a laptop chat in `~/ws-p`, edit a tracked file, add `new.txt`, add a 20 MB `big.bin`, and add `notes.txt` holding `AKIA` followed by 16 capitals. Move to cloud-1. | The card holds back `big.bin` (size), `notes.txt` ("looks like it holds a key") and `.env`. After Move, `git branch` on the laptop lists `desk/<thread>`, and `git status` is the same as before. On cloud-1 the edit and `new.txt` are there, and the three held-back files aren't. |
| G253 | PG | Ask a laptop chat to run `sleep 20` five times, one step each. Press Move to cloud-1 during the second. | The second step ends on the laptop; steps 3 to 5 run on cloud-1. No step runs twice, no API error, and the reply reads as one. |
| G254 | PF | In a cloud-1 chat, have it edit a file. Move to this laptop. | The chat runs in `~/.local/share/desk/worktrees/<thread>` on `desk/<thread>`. Your `~/ws-p` is untouched. "Use this in my folder" is offered only while `~/ws-p` is clean, and it fast-forwards. |
| G255 | PB1 | Close the lid for 5 minutes, open it, and send in a cloud-1 chat at once. | "reconnecting to cloud-1" for a few seconds, then delivered to cloud-1 once. No failover. |
| G256 | PD | On cloud-1, `systemctl --user stop desk`. Wait 2 minutes, then send in an idle cloud-1 chat. | The first time, it asks once to let cloud-1's code run on this laptop. Then it runs on the laptop at once, with the timeline notice: "Continued on this laptop: cloud-1's desk isn't running". `pwd` shows desk's worktree, holding the files as of the last snapshot. Starting cloud-1's desk again shows no branch. |
| G257 | PD | Stop cloud-1's desk and send straight away in an idle chat. | The waiting card counts down from 2:00 and then runs here. In a second chat, "Run here now" runs at once. |
| G258 | PD, PE | Start a long task on cloud-1, then block the laptop's link to it (block the box's address at the laptop's firewall, so other hosts still answer). Send in that chat, take over from the asking card, and have two more turns. Restore the link. | The card says cloud-1 was running the chat. After reconnecting, cloud-1 finishes the step it's in and goes no further; the branch shows "finishing step N after the takeover", and its banner offers [Continue it]. The chat shows "cloud-1 kept working after this chat moved here", listing the commands it ran, and the branch "(…cloud-1's branch)" has the same id on both machines. "Bring its files here" adds a `desk/<branch>` branch. Nothing is merged and nothing is lost. |
| G259 | PB2 | Mid-reply on cloud-1, `kill -9` its desk. Take over on the laptop, then start cloud-1's desk with the link up. | cloud-1 doesn't resume that chat. If it had written part of a step the laptop never received, that part shows as a branch, closed; otherwise no branch appears. |
| G260 | PD | After G256, start cloud-1's desk and wait. | After 5 minutes, at the chat's next idle moment, it moves back: "Back on cloud-1", with the laptop's changes in its files. |
| G261 | PH | With cloud-1 up, in a laptop chat, ask for a task that runs `sleep 150`. | After 2 minutes, the card names the signals. Not now hides it for this reply. "Don't ask in this chat" stops cards there, even after a restart. |
| G262 | PI | Turn on auto-move in Settings. Repeat G261. Then add a fake-key file and repeat it again. | A badge shows while auto-move is on. The first chat moves by itself at a step's end, with a notice and Bring back. With the key file, the card shows instead. |
| G263 | PB1, PD | Keep cloud-1 running, but block its SSH port to the laptop at the box's firewall. Send in an idle cloud-1 chat after 2 minutes. | It asks rather than running here, and says exe.dev reports cloud-1 running. |
| G264 | PG | From chat A, ask chat B to move to cloud-1. Then open a chat in a "keep on this machine" folder. | B's move is refused: only the owner's messages can move it. The kept chat's Move button is disabled with its reason, and no card ever offers to move it. |
| G265 | PB1, PD | With cloud-1 running, turn off the laptop's wifi and send in an idle cloud-1 chat. Wait 5 minutes. Turn wifi on. | "this laptop is offline"; the message waits and nothing runs here by itself. The card offers Run here anyway. With wifi back, the message reaches cloud-1 once, and no branch appears. |
| G266 | PK | Pair a second laptop with cloud-1. On it, stop cloud-1's desk and send in a cloud-1 chat; then press Move to this laptop on another. | Neither takes over or moves: both say laptop-a is cloud-1's gateway and offer "Continue here", which makes a branch on the second laptop. |
| G267 | PK | In a cloud-1 chat, have cloud-1 record an "Always allow" for `curl`. Move the chat to this laptop and ask for a `curl`. | The laptop asks before running it. |
| G268 | PF, PD | Put `scratch.txt` (yours, untracked) in `~/ws-p`. Fail a chat over to the laptop in your own folder ("use my folder"), make an edit, then bring cloud-1 back. | It doesn't go home by itself: a card asks, and lists `scratch.txt` under "your files that will travel". |
| G269 | PD | Send in a cloud-1 chat, then cut the link right after it's sent and before cloud-1's answer arrives. Take over from the card. Restore the link. | The card says the message may have reached cloud-1. The laptop answers it once in the main chat; cloud-1's answer to it is on cloud-1's branch, not in the main chat. |

## Done means

- PA to PI and PK are merged one at a time, with `bun test` and `bun run typecheck` green after each, and every commit within 150 lines of code and 150 of tests. PJ is merged or declined.
- FI's simulator gains a failover suite: a split where both sides write, then a heal, with seeded delays, cuts and duplicates. Every copy agrees on the branch id and on both views. Every request extends the one before it on its own line. No event is lost.
- An opt-in real-model test (`DESK_REAL_MODEL_TEST=1`) moves a chat at a step end and passes with `prefix_mismatch_behavior: "error"`.
- G250 to G269 pass in Chrome on the installed binary with a real exe.dev box, logged in `docs/uat/runs.md`.
- "Checked" below is filled in.
- The changes listed under "Changes this spec asks of other specs" are made in those specs, with the owner's yes, and `show-docs` has run.

## Checked (to fill in while building)

- Whether the prompt cache carries across two machines using the same Anthropic organisation, and when one uses exe.dev's keyless access.
- `git bundle create` with `^<tip>` prerequisites, and fetching it into a bare mirror, with hooks and filters off.
- That `GIT_INDEX_FILE` plus `commit-tree` and `update-ref` leave `HEAD`, the index and `git status` untouched, on the Git versions on macOS and Ubuntu LTS.
- How long exe.dev's `ls --json` takes, and what it says for a stopped VM, to size the provider hint.
- Sleep detection on macOS when the lid closes with the browser open, and whether Bun's timers fire late or all at once on wake (research note 07 lists this as unverified).
- That `desk sync --stdio` on a box with desk stopped fails with a distinct exit code, so "desk down" isn't confused with "unreachable".

## Owner decisions (2026-12-16)

- Open questions 15, 16 and 17: the recommendations are accepted. A server's code runs on the laptop sandboxed, after a one-time yes per server; one gateway laptop per server; a stale step finishes, then stops.
- The owner's condition: "as long as we are secure, and we can't suffer from man in the middle attacks." Every link uses SSH with host-key checking never turned off, a first-connect fingerprint shown to the owner (and fetched from the provider by a separate route where one exists), and desk's own pinned keys with a signed handshake on top (cloud.md FH).

## Open questions, with recommendations

1. **Should failover be automatic by default?** Recommendation: yes for threads that were idle as far as the laptop knows (`failover: "idle"`), but only when the evidence says the server isn't working: SSH reaches the box and desk isn't running, or the provider says the VM is stopped or gone. Ask when the box simply can't be reached, when this laptop is offline, and for threads that were mid-reply. Those are the cases where a fork is likely, and the owner asked for "default to local if the remote is down", not "if I can't see it".
2. **A third party to decide "down"** (fencing by powering off the VM through the provider). Recommendation: no. It stops every chat on the box and needs the provider API to work. Use the provider's status only as a hint that turns auto into ask.
3. **A hub waiting before it resumes after a restart.** Recommendation: wait for the laptop's epoch exchange, or 2 minutes. Waiting longer would stall the server's own work while the laptop sleeps.
4. **Going home after a failover.** Recommendation: auto, only for threads that came by failover, after 5 minutes of stable link, at an idle moment.
5. **Timers and triggers homed on the server during a failover.** Recommendation: they don't fail over, because they would fire twice if the server is alive. The chat says "cloud-1's timers for this chat wait until it's back".
6. **The machine in the peer boundary** (cloud.md FM commit 2). Every shared thread is already on every machine, so a move shouldn't void pairs or make a peer ask again. Recommendation: drop the machine from the boundary for shared threads; local-only threads can't be messaged across machines anyway.
7. **`suggest_move` in new chats.** Recommendation: build PH first and look at how often its signals fire and get accepted. Then add PJ, on for new chats, suggestion only.
8. **Syncing settings between machines.** Recommendation: not now. Each machine keeps its own (cloud.md decision 11). Settings, Machines can show where the placement settings differ.
9. **A battery or lid-close signal** (`pmset -g batt` on macOS, no new dependency). Recommendation: later, as one more upfront signal that only suggests.
10. **Merging a takeover branch back.** Recommendation: never for the conversation. Offer "Send its last answer here" as a peer message, and its files as a git branch.
11. **A takeover branch whose old home is gone for good.** Its `thread.created` is written by the old home, so it may never exist. Recommendation: the main chat's marker shows the stale events read-only, and FP's "Continue here" starts from them if you want to go on.
12. **Pushing to GitHub instead of bundles.** Recommendation: bundles by default, since they need no credentials on the box (cloud.md open question 11). `git.fetch` per workspace, once the box has its own token.
13. **Laptop chats while the laptop is off** (the phone through FN). Recommendation: they wait. A hub never takes over a laptop chat (decision 5). Start the work on the server if it must go on while the laptop is closed; with the server as primary, that's the default.
14. **The default for a folder only the laptop has.** Recommendation: the primary, after the one-time copy card, as above. "Run here instead" is one click, and keep-on-this-machine is per folder.
15. **Running a server's code on the laptop.** A takeover or a move here runs the chat's commands (tests, scripts) on code the server wrote. cloud.md decision 11 said files come back only as a branch you merge yourself. Recommendation: allow it in desk's worktree only, sandboxed, with the laptop's own permission rules, after a one-time yes per server ("Let chats from cloud-1 run here with their files? Commands stay sandboxed."). Without the yes, failover with files asks every time. The owner decides, because it changes decision 11.
16. **Two laptops.** Recommendation: one gateway per server (decision 8), as above. Letting any laptop take over needs laptops to see each other's events, which is cloud.md open question 13 (signed events), not this spec.
17. **Stopping the server's stale step on heal.** Recommendation: let the step finish, then stop, as a mid-reply move does, rather than kill it. Killing loses work the laptop's "idle" may have misjudged; letting it finish costs at most one step of tokens, and Stop on the branch still kills at once.

## Sources

From the research note of 2026-12-16 this spec was written with:
- Claude Code on the web, `--teleport` and Remote Control, at code.claude.com: one-way handoff, teleport as a copy (the silent fork desk avoids), bundles under 100 MB, 2-minute backgrounding.
- Codex Handoff (learn.chatgpt.com): moves chat and code, one worktree per chat.
- Devin `/handoff` and `/pickup` (docs.devin.ai): both directions, carries the work-in-progress diff minus credential files.
- Copilot `/delegate` (docs.github.com): a checkpoint commit on a new branch.
- Cursor's forum thread 162470: cloud-to-local only when a local agent exists, and the workaround loses the chat.
- Kleppmann, "How to do distributed locking": fencing tokens.
- Raft §5.1 to 5.4: terms, and needing a majority.
- LiteFS "How it works": async replication that drops the old primary's writes.
- Litestream tips and its v0.5 generations.
- git-pull's `--ff-only` default.
- Matrix's room v12, state resolution v2, and transaction ids.
- Automerge's conflicts page, and Ink & Switch's local-first essay.
- METR's task-length paper.
- GitHub's post on making Copilot CLI more selective about delegation.

Unverified there, and not relied on here: Codex's local-to-cloud handoff, and VS Code's 3-hour reconnection grace.

## Review log

**2026-12-16, adversarial review** (against CLAUDE.md, `docs/principles.md`, `docs/spec/cloud.md`, `docs/spec/branches.md`, `docs/spec/m3.md`, `research/07-sync-multidevice.md`, and `src/loop/reply.ts`'s `resume` and `endOpenCalls`). The research note of 2026-12-16 that "Sources" lists isn't in the repo, so its claims weren't re-read. Note 07 calls automatic transfer of ownership unsafe with a sleeping laptop. This spec keeps automatic failover because the owner asked for it, and the fixes below narrow it to the cases where the evidence says the server isn't working. Each finding and what changed:

**Split brain**
1. **A plane ride forked every chat you touched.** "This laptop is offline" counted as "down", so with the server fine, every chat you sent in moved here after 2 minutes and forked on landing. Fixed: offline and refused never fail over by themselves; the card says the server is probably fine (link health, decision table, G265).
2. **G256 contradicted the table.** Stopping desk on a running VM makes the provider say "running", which the table answered with a question, yet G256 expected an automatic takeover. Fixed: a new state, "desk down" (SSH reaches the box, desk doesn't answer), is safe to fail over automatically; "unreachable" is automatic only when the provider says stopped or missing.
3. **Two laptops could start the same epoch.** Laptops don't sync with each other and nothing is relayed, so two laptops taking over one server chat would each write epoch n+1, and neither could ever see the other's version. "A higher epoch wins" had no answer for a tie. Fixed: one gateway laptop per server (Words, decision 8, PK1, G266); the others get "Continue here".
4. **A move cut halfway to a third machine could collide with a takeover.** Fixed: a takeover's epoch is one more than any epoch the laptop has seen named, a `thread.released`'s target included. A held release to this laptop is finished as a move, not taken over.
5. **Sleep detection read the wall clock.** A clock set back, or an NTP jump, looked like sleep or like none. Fixed: awake time is counted by the 5 s tick itself, capped at 10 s a tick; shown times are the laptop's own. Clock skew can't move the cut, because the stale rule reads only epochs and `originSeq`.
6. **The stale rule couldn't be applied everywhere, and broke on `upTo: null`.** It needed `upTo`'s sequence, which a copy might not hold, and it assumed the laptop held some event of the old epoch. Fixed: `upTo` carries `{id, originSeq}` or `null`, and the rule is stated over the event and the thread's moves only.
7. **The fence would have refused stale events and stalled the link.** cloud.md's ingest accepts only the current home's epoch, and a refused event is a gap in that origin's sequence, which FI never gets past. Fixed: past-epoch events from that epoch's home are stored and marked stale; listed as a change to cloud.md.
8. **Snapshots could be ahead of the conversation.** Files and events travel separately, so the laptop could continue a chat whose files held edits from steps it couldn't see. Fixed: each snapshot names its event, and is used only once the laptop holds that event.
9. **A takeover cut halfway** wrote `thread.moved` before the files were checked out. Fixed: files first, then one transaction; a restart re-checks out the worktree before anything runs.
10. **A crash mid-move restarted the reply locally.** `resume()` settles every cut execution, which would answer here a reply that was moving. Fixed: a thread with an unfinished `thread.moving` resumes the move, not the reply. A cancelled or failed mid-reply move now carries the reply on here; before, it was cut and left with no machine to continue it.
11. **The server's stale work could be invisible.** "No branch appears" when cloud-1 crashed, even if it had written half a step the laptop never got. Fixed: the branch appears whenever cloud-1 wrote anything after `upTo` (G259).
12. **Heal killed the server's running command.** The laptop's "idle" can be minutes old, so a takeover could kill a long build started by the phone or a timer. Fixed: the step finishes, then stops; Stop on the branch still kills at once (open question 17).

**Data**
13. **A hostile server could make the laptop act.** A hub-written `perm.rule` ("Always allow") or an unanswered `msg.user` would have been honoured or answered on the laptop after a takeover or move, and a hub could release a chat to the laptop unasked. That breaks cloud.md's "a compromised server can't run anything on the laptop". Fixed: decision 9: other machines' permission rules don't apply on the laptop (a guard-rail change, PK2 on an `owner/` branch); only the laptop's own messages are answered by themselves; an unasked release waits for [Accept]; G267.
14. **The laptop ran server code, against cloud.md decision 11,** without saying so. Fixed: said plainly, bounded to desk's worktree and the sandbox, a one-time yes per server, and listed as a change to cloud.md (open question 15).
15. **Your own untracked files could leave silently.** The move card was skipped whenever nothing was held back, so a `notes.md` or a `config.local.json` holding a password that matched no pattern travelled with no dialog, and auto-move and auto return home did the same. Fixed: untracked files the chat didn't write always show the card; the timeline lists what travelled; auto-move and return home ask instead.
16. **Return home took your own folder's other work.** After "use my folder", going home ran the save step on your folder, carrying unrelated uncommitted work to the server with no card. Fixed: it asks (G268).
17. **New chats in a copied folder were silent either way.** They'd run on the server's stale copy, or carry the laptop's new files with no card. Fixed: a "behind" row in `defaultHome`.
18. **The save step's scope was "the whole tree".** It's now tracked and untracked, never ignored, never held back, so a `.env` isn't committed into your repo even when it doesn't travel. The never-send list gains `*.env`, `*.tfvars`, kube, docker and gnupg configs and service-account files. The scan covers unpushed commits up to 20 MB and says what it didn't read. Symlinks travel as links. The card warns that `git push --all` would publish `desk/` branches.

**UX**
19. **The return could merge the branch's files by accident.** Returning to cloud-1 could reuse the folder where cloud-1's stale work wrote. Fixed: a fresh worktree for the returning chat; the branch keeps the old folder.
20. **A message could be answered twice without warning.** An outbox entry sent before the cut, with its answer lost, is answered here and on cloud-1. Fixed: the card says so, and the second answer is on the branch (G269).
21. **Effects outside desk can happen twice during a split.** Fixed only as far as honesty allows: said in the Goal, and the marker at `upTo` lists the commands cloud-1 ran after the takeover.
22. **In-between states were scattered.** Fixed: one table, "Every state in between, and the way out", with what you see and how to leave each.

**Invariants**
23. **Invariant 4 was claimed too strongly.** During a cut, two reply.ts instances do write to one thread id. Fixed: the table says it holds per copy and is restored by the pure stale rule. Every projection, and `resume()`'s `openExecutions`, read the view without stale events, so a restart never closes another machine's stale work inside the laptop's thread, and a stale rename never retitles the main chat.
24. **The branch view's order would break under FA1.** branches.md sorts a branch's view by cursor, which differs per machine, and FA1's key puts epoch first, which would put a branch's own epoch-0 events before inherited epoch-n ones. Fixed: the takeover branch's view is three parts joined in order; listed as a change to branches.md. "Every event was written by cloud-1" now excepts spoke redactions.
25. **A missing blob would change an old message's bytes.** Fixed: a takeover that lacks any blob through `upTo` asks, with "Continue here" as a fork.

Left open for the owner: open questions 15 (server code on the laptop), 16 (one gateway per server) and 17 (finish the stale step rather than kill it). Package sizes for PB2, PD2, PD3 and PE1 grew and need re-planning against the 150-line rule before Increment 7.
