# Child chats: chats under chats, started by the owner or by a model

Status: **approved, 2026-12-18, with the owner's changes** (see "Owner's decisions"). **Built on main by 2026-12-20 (CCA to CCK and CCT); CCL, the docs, is done:** the golden paths are in `docs/uat/golden-path.md` and the other specs carry the changes below. The owner, the same day, after a chat on GLM answered "No — I don't have a way to create chats" when asked for a new chat under it: "Child chats is a fundamental part of desk, and the harness needs to know all the features of Desk so it can utilize it." This spec is issue #29 (subchats) and the core of #23 (child threads, M5a package BC), redesigned on what desk has now. It is built as packages CCA to CCL plus CCT, **right after v0.1 is green and before Ultracode**, which builds its workflow agents on it. The core changes (CCA, CCE, CCG, CCT) and the guard-rail edits (CCB) are approved. Telling each new chat what desk can do is AWARE's job (`docs/spec/awareness.md`), built for v0.1; child chats only register their line there (decision 12).

**Read first:** `docs/principles.md`, `CLAUDE.md` (the invariants), `docs/spec/m5a.md` "Agents" (the earlier design), `docs/spec/chats.md` (peer mode), `docs/spec/branches.md`, `docs/spec/ultracode.md`, `docs/spec/acp.md`, `docs/spec/import.md`, `docs/spec/yolo.md`. On main: `src/types.ts`, `src/loop/reply.ts`, `src/loop/asks.ts`, `src/loop/resume.ts`, `src/peers/seam.ts`, `src/peers/tools.ts`, `src/permissions/{limits,rules}.ts`, `src/http/threads.ts`, `src/store/{events,usage}.ts`.

## What the owner gets

- **Chats nest.** A chat can have chats under it, and those can have their own, up to 3 levels. In the sidebar they fold under their parent, collapsed: one quiet line, "▸ 3 chats · 1 running". A child's header links back to its parent.
- **You start one** from a chat's ⋯ menu: **New chat under this one**. It opens a new chat in the parent's folder, on the parent's model, provider and effort, which you can change before sending.
- **A model starts one** with a new tool, `start_chat`: it writes the task and may pick the folder, model and provider (the parent's by default). In the parent's folder or inside it, desk doesn't ask you; a folder outside always asks. The parent either waits for the child's reply or carries on and reads it later with `read_chat`.
- **When a child finishes and nobody is waiting,** a small triage worker reads its task and reply and picks one of three: a quiet note in the parent, **continue** the parent once with the result, or **notify** you. You can fix the choice per chat instead (decision 13).
- **A child is a real chat.** You can open it, read it, talk to it, branch it, ask it a side question, stop it.
- **It can never do more than its parent:** no looser permissions, folder access, YOLO or budget. Depth, children per chat and children running at once are capped in the `limits` section, which only you can raise.
- **You never miss a child's question.** Its ask shows in the child, as a "!" on the parent in the sidebar, and on the parent's `start_chat` card while the parent waits.
- **Stop on a parent offers to stop its children too.** Activity adds a child's cost to its parent's.
- **Every new chat knows it can make chats.** AWARE's system prompt block gains a line about child chats, and `desk_help("child chats")` explains them, so a model stops saying it can't make chats.

## What exists today (checked on main, 2026-12-18)

- `thread.created` has `branch` (a fork of the same conversation) and `kind: "chat" | "btw"`. **No thread has a parent.** `asks.ts` says so in a comment: "Threads have no parent yet, so each chat is its own root."
- **The peer tools** (`src/peers/tools.ts`): `list_chats`, `send_to_chat`, `ask_chat`, `read_message`. They reach other chats only through `ThreadsSeam`, which reply.ts builds per execution (`peers.forExecution`) and puts in `ToolCtx.threads`. A message from another chat runs the target in **peer mode**: its thread rules are ignored and every allowed call that isn't a read asks (`asks.ts`).
- **reply.ts is 454 lines** (limit 500). ACP's ACF takes it to 452.
- **Limits** live in the `limits` section of `permissions.json`, read through `src/permissions/limits.ts` (`peers`, `replySteps`, `branches`, `btw`). The file is the owner's; no tool can write it.
- **Built-in rules** start with `{tool: "*", effect: "ask"}`, so any tool without a row asks. An ask card shows the tool and `resourceOf` (a path, or a command line).
- **New chats** pin `system` (the default text in `config.ts`, or the owner's `system` in `settings.json`) and `tools` (`newThreadTools`) at `thread.created`, in `postThread`.
- **After a restart** `resumeAfterRestart` ends each open execution `cut`, then `settle` runs any thread that still needs a reply. So a cut chat carries on by itself.
- **Usage** is projected per thread and day in `usage_daily`; Activity sums it per thread.

## What changed since m5a.md

| m5a.md (2026-12-15) | Now | So this spec |
|---|---|---|
| A child is an "agent": it works for one task, then reports; its composer is disabled; `kind: "agent"` | The owner wants children as chats he can open and talk to (#29, and today's words) | A child is `kind: "chat"` with a `parent` link. The owner can talk to it; doing so takes it over (decision 8). |
| `ctx.threads.createChild`, a new host seam, and `replies.settled` in reply.ts | `ThreadsSeam` exists (chats.md) and is the one door from a tool to other chats; reply.ts is near its limit | The seam gains three methods. reply.ts changes **one line** (plus a comment). Waiting watches the bus. |
| The `agent` tool, with profiles from `.claude/agents` | Profiles need trust and skills (BA, BE), not built | `start_chat` without profiles. `start_chat {profile}` comes with BE. |
| Children take no checkpoints; rewind on roots only | Branches proved per-folder rewind across threads ("one writer per folder") | A child takes its own checkpoints, as any chat; the rewind rule covers the whole family. |
| A step and token budget read by reply.ts | The usage projection and the bus are built | A watcher off the request path stops a child at its budget, with no reply.ts change. |
| `DESK_AGENT_BUDGET`, `DESK_ROOT_BUDGET` in env | Caps live in `limits` (settled rule 3) | `limits.children`. |
| Only root chats are peers; children never get peer tools | Peers, pairs and peer mode are built and safe | Children are chats, so they are peers too. |
| Workflow agents are BC children | Ultracode made them fresh branches, waiting for BC | A workflow agent is a **hidden child chat** (section "Ultracode on child chats"). |
| Anthropic only | OpenAI endpoints, ChatGPT plans, ACP agents | A child may run on any provider the owner set up, with that provider's rules. |

## Decisions

### 1. A child is a chat with a link to its parent

One additive field on `thread.created`:

```ts
// src/types.ts
parent?: ChildOf;

// Present on a chat that was started under another. The parent is any thread
// that can reply: a chat, a branch or another child. Never changed later.
export type ChildOf = {
  thread: string;                        // the parent
  by: "owner" | "model" | "workflow";    // who started it; "workflow" is Ultracode's (hidden)
  call?: string;                         // the parent's start_chat or run_workflow call
  execution?: string;                    // that call's execution
  depth: number;                         // 1 under a top-level chat
  budget?: number;                       // tokens; set when a model started it (decision 7)
};
```

- **A child keeps `kind: "chat"`.** Everything that works on a chat works on it: the composer, branches, `/btw`, rewind, search, archive, peers, workspace change.
- **It is not a branch.** A branch continues the *same* conversation (it reads its parent's history through the view); a child is a *new* conversation that sees only what it was given. A child of a branch is a child of that branch thread. A branch of a child has `branch.chat` = the child.

| | Branch | Side question (`/btw`) | Child chat | Another chat (peers) |
|---|---|---|---|---|
| Conversation | the same, forked | the same, read-only | a new one, with a task | a separate one |
| Acts with tools | yes | never | yes | yes |
| Shares the cache | yes | yes | yes, when started by a model on the same model | no |
| Who starts it | the owner | the owner | the owner or a model | already exists |
| How results come back | the owner reads it | the panel | the report, as a tool result | `read_message`, in peer mode |
| In the sidebar | ⑂, folded under the chat | never | ↳, folded under its parent | its own row |
- **The projection.** Migration `core-010-children` adds `parent`, `parent_by`, `depth` and `root` to `threads`, with an index on `parent`. `root` is the top-level chat of the family: the parent's `root` for a child, the chat's `root` for a branch, itself otherwise. Existing rows get `root = chat`. `rebuildProjections` covers it.
- **`ThreadSummary`** gains `parent?`, `childBy?` and `depth?`, so the sidebar nests without reading events.
- **Two small store helpers,** in new `src/store/lineage.ts`: `ancestors(db, thread)` (at most `maxDepth` rows, one indexed lookup each) and `descendants(db, thread)` (a recursive query on the `parent` index).

**The three ways a child starts:**

| | Owner: "New chat under this one" | Model: `start_chat` | Workflow agent (ultracode.md) |
|---|---|---|---|
| First message | the owner's | the parent's task, after desk's line | the runner's |
| `system` and `tools` | a new chat's, as `postThread` makes them | **the parent's tools, byte for byte;** the parent's `system` too when model, provider and folder match | the same |
| Rules | its own | the parent's in that folder, plus its own (decision 5) | the same; "Always" goes to the chat |
| YOLO | its own picker, as any chat | default only (decision 6) | default only |
| Budget | none | `children.budgetTokens` (decision 7) | ultracode's `agentTokens` |
| Limits | depth | depth, per chat, running at once | ultracode's own caps |
| Sidebar | nested | nested | hidden; shown on the run's card |
| The owner can talk to it | yes | yes, and that lifts its budget | no (409) |
| After a restart | carries on, as any chat | carries on, as any chat | not restarted |

**Why copy the parent's `system` and `tools`** for a model-started child: it can then never have a tool its parent lacks, and on the same model its first request reads the parent's prompt cache (tools and system come first). They are copied into the child's own `thread.created`, so they are pinned there and never read from the parent again (invariant 2).
- **The system prompt names a model and a folder** (AWARE's block). So `system` is copied only when the child's model, provider and folder are the ones the parent's `thread.created` names. Otherwise the child gets a system prompt composed by AWARE for its own model, provider and folder, exactly as a new chat would; it then can't share the parent's cache anyway, since the model or the prefix differs. The tools are copied either way.
- On an ACP agent (acp.md), the child pins `system: ""` and `tools: []`, as every agent chat does.

### 2. The owner starts one

- **⋯ menu, "New chat under this one".** It opens the new-chat composer, titled "New chat under "<parent>"", with the parent's current folder, model, provider and effort chosen. Nothing exists until the owner sends, as with any new chat.
- **The right-click menu, New chat › Under this chat** (`docs/spec/context-menu.md`): a second way in, on a chat's row and on a chat's tab. It opens the same panel for the same chat, so it has the same choices and the same refusal on send (the route's, when `children.maxDepth` is reached). It is disabled on an imported record ("Imported chats can't have chats under them.") and not listed on an archived chat. The other five items under New chat (Right, Left, Above, Below, As a tab) make an ordinary chat with no parent.
- **`POST /api/threads`** takes `parent?: string`. The route checks the parent exists, is a `chat` (not a `btw`, an imported record or a workflow thread), and that `depth` stays within `children.maxDepth`, else 409 "Chats nest at most 3 deep. Start this one under a chat higher up." It writes `parent: {thread, by: "owner", depth}`; the rest is `postThread` as today.
- **No budget, no inherited rules, YOLO as usual.** It is the owner's own new chat, placed under another one. The per-chat and at-once caps don't apply: they are brakes on models.
- **"Carry this conversation"**, a box under the composer, off by default, adds decision 10's transcript.

### 3. A model starts one: `start_chat` and `read_chat`

```ts
start_chat {
  task: string;           // the whole brief: the new chat sees nothing else of this one
  title?: string;         // a few words for the sidebar; the task's first line if absent
  folder?: string;        // this chat's folder if absent; a relative path is from it
  model?: string;         // this chat's current model if absent
  provider?: string;      // this chat's provider if absent
  effort?: Effort;        // this chat's current effort, if the model takes it
  wait?: boolean;         // false: return the new chat's id at once (default)
  carry?: boolean;        // true: also give it this conversation, as text (decision 10)
  budgetTokens?: number;  // less than the default, never more
  chat?: string;          // instead of a new chat: a follow-up task for an idle chat this chat started
}

read_chat {
  chat: string;           // a chat this chat started
  wait?: boolean;         // true: wait until it is idle, then read
}
```

**What `start_chat` does,** in the children seam (`src/children/create.ts`), in this order:
1. **Refuse** with one readable line when: the execution works for another chat's message ("Only the owner's own messages can start chats under this one."); the child would be deeper than `maxDepth`; this chat already started `maxPerChat` children that aren't archived; `maxLive` children of this family are running; the folder doesn't pass `checkFolder` (the same refusals as `change_workspace`); the model isn't in the provider's list; the provider is a ChatGPT plan and "Let ChatGPT chats run in the background" is off (a model-started chat is background use, chatgpt.md); the provider is an ACP agent that is off.
2. **Ask the owner only for a folder outside the parent's,** or when the owner's own rule says to ask (decision 4).
3. **Write, in one transaction:** the child's `thread.created` (`parent: {thread, by: "model", call, execution, depth, budget}`, the parent's `tools`, the `system` decision 1 says, the chosen model, provider, effort and folder, the title); if `carry`, the transcript as a `msg.system` (decision 10); then the task as `msg.user {text, clientId: "task-<call>", from: {parent: {thread, call}}}`, whose text is:

   > [desk] Chat <parent id> started this chat and gave it the task below. Your last reply goes back to that chat as your report. The owner can read this chat and join in.
   >
   > <the task>

4. **Start it:** `replies.start(child)`.
5. **Return** the id at once: "Started chat "Fix the upload test" (id 0193…) under this one, in ~/work/api, on GLM 5.4 (zai), budget 500k tokens. It works on its own. Read its reply with read_chat." With `wait: true`, wait (below) and return the report instead.

- **The child's id** is a UUID made from a SHA-256 of the parent's id, the execution id and the call id (`childId` in `src/store/lineage.ts`, so the hash stays with the other Bun APIs and `src/children/` has none). So `onRestart` can name it from `tool.started` alone, and a retried call finds the same chat.
- **A follow-up** (`chat` set): only a chat whose `parent.thread` is this thread, `by: "model"`, idle, and not taken over by the owner (decision 8). The task is appended as a new `msg.user {from: {parent}}` and the chat started; the same `wait` rules apply. Any other chat: "This chat didn't start chat <id>." A child made before a fork belongs to the thread it was made in: from a branch, "That chat belongs to another branch of this chat; start a new one."
- **Tool flags:** `kind: "other"`, `parallel: false`, `checkpoint: false` (it changes no file in this chat's folder; the child takes its own checkpoints).

**Waiting.** The seam's `waitForChat(child, signal)` listens on the bus for `execution.ended` in the child. On each, after one tick (reply.ts publishes the end before it releases the thread and settles), it asks `replies.isRunning(child)`; idle means done. It never tracks running state itself (invariant 4). The waiters it holds are its own calls in flight. If the parent is stopped while waiting, the call returns at once: "Stopped waiting. Chat <id> goes on unless the owner stopped it too; read its reply later with read_chat."

**The report** is built like `answerText` (src/peers/release.ts) from the child's events after the latest parent task: a status line, then the text of its last reply.

> Reply from chat "Fix the upload test" (0193…): done, 6 steps, 48k tokens
>
> <the child's last reply>

- If the owner wrote in the child after that task: "The owner joined chat <id> after your task, so its replies stay there. Ask the owner." The owner's words never travel to the parent by accident.
- Stopped, failed, budget and step limit say so, with the text so far.
- **It reaches the parent model only as a tool result,** capped by `runTool` at 30,000 characters. The child may have read a hostile file, so its words go where untrusted text goes.

**Read later.** `read_chat {chat}` returns the same report for a chat this thread started (`by: "model"`, its `parent.thread` this thread or one in this thread's view). Still running: "Chat <id> is still working (step 4, 21k tokens so far)." and, with `wait: true`, it waits as above. `kind: "read"`, `parallel: true`, so several waits in one step run together.

**When nobody is waiting.** A model-started child that goes idle after a parent task, with no call waiting for it, is triaged (decision 13): a note, a continue, or a notice to the owner.

### 4. When desk asks before a model starts a child

The owner's decision: "don't ask me each time".
- **In the parent's folder or inside it: no card.** A built-in row `{tool: "start_chat", effect: "allow"}`. The limits (decision 7) are the brake, not a card.
- **The resource is the folder.** `resourceOf("start_chat")` is the child's folder relative to the parent's: `.`, `sub/dir`, or `../other` when it is outside. So the owner can bring the card back in `permissions.json`: `{tool: "start_chat", effect: "ask"}` asks for every child, `{tool: "start_chat", match: "sub/*", effect: "ask"}` only for those in `sub/`, and `{tool: "start_chat", effect: "deny"}` turns `start_chat` off.
- **A folder outside the parent's always asks,** inside the tool, once, with no Always, whatever the rules say, as `change_workspace` does: "The model wants to start a chat that works in ~/other, outside this chat's folder ~/work/api." The card shows the title line ("start chat "Fix the upload test" on GLM 5.4, in ~/other") and the whole task.
- **`read_chat`** is allowed (`{tool: "read_chat", effect: "allow"}`) and counts as a read in peer mode: it reads only this chat's own children.
- **Never from another chat's message.** `start_chat` joins `OWNER_ONLY` in `asks.ts`, under either peer-mode setting.

### 5. Permissions: never looser than the parent

| | A model-started child gets | Why it is never looser |
|---|---|---|
| Tools | the parent's pinned list | copied |
| Folder | the parent's, a subfolder, or one the owner allowed on the card | decision 4 |
| Sandbox | `defaultPolicy` for its folder, its own temp folder, the folder's `.env` switch | the same policy any chat in that folder gets |
| Rules | built-ins, `permissions.json`, then the "Always" rules of each ancestor **that works in the same folder now**, then its own | ancestors' rules were the owner's answers for that folder; a parent in another folder passes nothing down |
| Peer mode | a child's own executions are the owner's work (its first task came from an owner-started execution); messages from other chats run it in peer mode, as any chat | `start_chat` is refused in peer mode |
| YOLO | default only (decision 6) | |
| Budget | at most the parent's remaining budget (decision 7) | |

- **How rules are read.** `asks.ts` line 131 builds `thread: threadRules(sinceWorkspaceChange(events))`. It becomes `[...inheritedRules(thread, workspace), ...threadRules(...)]`, with `inheritedRules` in new `src/children/rules.ts`: for each ancestor from `ancestors()` whose current folder is `workspace`, its `threadRules(sinceWorkspaceChange(viewOf(ancestor)))`. Views come from reply.ts's thread cache. At most 3 ancestors, on the tool path, never the request path. Owner-started children read only their own, like any new chat.
- **"Always" in a child** writes the rule to the child, and the button says "Always in this chat". So its own children inherit it; its parent and siblings don't. Open question 3 offers m5a's "write it to the root" instead.

### 6. YOLO

- **A model-started child runs in default mode.** The YOLO route answers 409 for it: "A chat another chat's model started asks as usual; YOLO isn't available here. Turn YOLO on in a chat you started." yolo.md already planned a 409 for children ("a child follows its root chat").
- desk already allows writes and commands inside the folder without asking, so what a child asks about is mostly the network and folders outside. **Later** (open question 2): yolo.md's own plan, where a child follows its root's mode and spends from the root's cap.
- An owner-started child has its own picker, as any chat.

### 7. Budgets and limits

```jsonc
// ~/.desk/permissions.json. Caps: only the owner raises them, and Guard rails shows each one raised.
{
  "limits": {
    "children": {
      "maxDepth": 3,          // levels under a top-level chat, owner-started children included
      "maxPerChat": 20,       // children one chat's model started that aren't archived
      "maxLive": 4,           // model-started children running at once in one family
      "budgetTokens": 500000, // per model-started child, its own descendants included
      "autoContinuesPerHour": 3, // triage "continue"s per parent per hour (decision 13)
      "triageTokens": 4000    // the most one triage call reads and writes
    }
  }
}
```

- **The defaults** are m5a's owner decisions (4 at once, 20 per execution, 500,000 per child), with depth 3 as the owner suggested today.
- **A child's budget** is the smallest of `budgetTokens`, the model's `budgetTokens`, and its parent's remaining budget when the parent has one. Pinned in `parent.budget`.
- **Counting** is `countedTokens` (input, output and cache writes in full, cache reads at a tenth), from `usage_daily` rows of the child and its descendants: one indexed query, off the request path.
- **The watcher** (`src/children/budget.ts`) listens on the bus for `msg.assistant` in a family that has a budgeted child. Past the budget it calls `replies.stop` on that child and its running descendants, then appends to the child `msg.system {shown: true, text: "desk stopped this chat: it used the 500k-token budget chat <parent id> gave it. Send a message to go on; what you ask for yourself isn't counted."}`. It overshoots by at most one step.
- **Workflow agents** count against ultracode's caps, not these.

### 8. The owner joins a child

- The owner can type in any child that isn't a workflow agent. From the owner's first message on, the chat is **taken over**: its budget no longer applies (the owner is now spending, as in any chat), the parent's `start_chat {chat}` follow-ups are refused ("The owner took over chat <id>; message it with send_to_chat."), and reports say the owner joined. Taken over means "has a `msg.user` with no `from`", the same indexed query `autoTitle` uses.
- Rules, YOLO and tools don't change: they were fixed when it started.

### 9. Stop, restart and archive

- **Stop on a parent offers to stop its children.** When any descendant runs, the Stop button opens a two-item menu: **Stop this chat** (first, and what Esc does) and **Stop this chat and its 2 running chats**. `POST /api/threads/:id/stop` takes `{children?: true}`; the route calls `replies.stop` on each running descendant (from `descendants()`), then the parent. reply.ts's own chain withdrawal (peer messages) runs as today.
- **A waiting `start_chat` or `read_chat`** returns at once on Stop (decision 3).
- **A desk restart** cuts every open execution, as today. A child that still needs a reply carries on through `settle`, exactly as any chat does: children are chats. The parent's open call gets its tool's `onRestart` text instead of the generic one: "desk restarted while this waited for chat <id>. That chat goes on by itself; read its reply with read_chat." Then, when the child goes idle, it is triaged (decision 13). Workflow agents are not restarted (ultracode).
- **`ToolDef.onRestart?(started, thread): string`**, a pure function of the call's `tool.started` and its thread, used by `resume.ts` in place of the generic text. M5a and ultracode both planned it; it lands here.
- **Archive cascades.** Archiving a parent archives its descendants in one transaction, refused (409) while any of them runs; restoring restores them. A child can be archived alone.

### 10. The first request is pure; carrying the conversation is opt-in

- **Without `carry`**, a model-started child's first request is: the pinned `system`, the pinned `tools`, and one user message, desk's line plus the task. No byte of the parent's conversation. Request N+1 extends it (invariant 3); the builder doesn't change.
- **With `carry: true`**, or the owner's box, `src/children/carry.ts` writes the parent's conversation, as text, into a `msg.system` (not shown) stored before the task. A note goes out with the first user message after it, so the request is `[task, transcript]`, as import.md's continuation is. The transcript is built once, when the child starts, from the parent's view up to the `start_chat` call (`carried.through`, kept in the note's header): the owner's and model's text, each tool call as one line with its title, each result cut to 2,000 characters. It is capped at the smaller of 100,000 estimated tokens and 40% of the child's model's context window, keeping the newest part and saying what was left out.
- **When you want the same conversation, branch instead:** a branch carries it natively and shares the cache, on the same provider. Carry is for a different model or provider, or a fresh start with context.

### 11. How the rest of desk sees a child

- **Sidebar** (`src/web/packages/threads/`): children fold under their parent, collapsed by default: "▸ 3 chats · 1 running", counting the chats directly under it, and as running each of those that runs or has a running chat under it (the owner chose direct counts on 2026-12-22). Open, each is a row indented with ↳, newest first, with its own children folded the same way. A family where anyone needs the owner shows "!" on the top-most visible row, so a collapsed tree never hides an ask. Archived children leave with their parent. Workflow children never show.
- **The child's header:** one quiet line, "↳ under <parent title>" (a link), plus "budget 120k of 500k" for a model-started child until the owner takes it over. The parent's task message shows a "from <parent title>" tag.
- **The parent's header:** "↳ 3 chats", only when it has children; it opens the same list as the sidebar.
- **The `start_chat` card** in the parent's timeline: one line, "↳ Started "Fix the upload test" · GLM 5.4 · running · Open". While the parent waits and the child asks, the card grows a second line with the ask and its Allow, Deny and Always buttons, which answer through the child's own route. `read_chat`'s card shows the report folded.
- **`list_chats`** lists children like any chat and marks the ones this chat started: "started by this chat".
- **Rewind:** branches.md's "one writer per folder" rule widens from "the threads of this chat" to "the threads of this family" (same `root`), so a rewind waits for running children in that folder, and the confirm names them. Rewind in a child is a rewind of the shared folder, with the same warning.
- **Activity:** a chat's row includes its descendants' tokens and cost, with one folded sub-row per child. Workflow agents fold into the chat the same way.
- **Search** finds children as chats. **Peers** can message a child like any chat.

### 12. Awareness: child chats register with AWARE

The owner's second point, "the harness needs to know all the features of Desk", is package AWARE (`docs/spec/awareness.md`), built for v0.1: a system prompt block composed at `thread.created` from a `FeatureNote` each package registers in `src/awareness/notes.ts`, a read-only `desk_help(topic)` tool, and a note when the model changes. Child chats add nothing of their own to that machinery. They register one note, in `src/web/packages/children/about.ts`:

- **tools:** `start_chat`, `read_chat` (so the note leaves new chats when both are turned off, as AWARE does for any package);
- **topic:** `child chats`;
- **line:** "Chats nest: you can start a chat under this one for a separate task with start_chat and read its reply with read_chat; the owner can start one from the chat's ⋯ menu, New chat under this one.";
- **how-to** (what `desk_help("child chats")` returns): what a child sees (only the task, unless `carry`), waiting versus reading later, follow-ups with `chat`, when desk asks (a folder outside), the limits, that the owner can join a child, and what happens when a child finishes and nobody waits.

Turning the guide on or off, and where the owner's own system prompt goes, are AWARE's settings; this spec has no `guide` setting.

### 13. When a child finishes and nobody is waiting: the triage worker

The owner: "it depends. we could have a worker agent check to see if this needs to notify me and that should add to the conversation or if it should just be a note."

**When it runs.** A model-started child (`by: "model"`) goes idle after a parent task (decision 3's wait test: `execution.ended`, one tick, not running), and no `start_chat` or `read_chat` call is waiting for it. Not for a child the owner took over (decision 8): it gets the note, since the owner is already there. Not for workflow children. At most once per task: the key is the task's `msg.user` id, and a `child.triaged` with that key ends it. After a restart, `resume` triages any idle child whose newest task has no `child.triaged`.

**What decides,** per parent chat, from the owner only:

| Setting | What happens |
|---|---|
| **Let a worker decide** (default) | the triage call below picks one of the three |
| Always a note | `note` |
| Always continue | `continue` |
| Always notify me | `notify` |

- Set in the parent's ⋯ menu, "When a chat under this one finishes", through `POST /api/threads/:id/children {whenDone}`, which appends the package event `children.when_done {mode}` to the parent. Only that guarded route writes it; no tool can. The default for new chats is `children.whenDone` in `settings.json` (`"worker"` when absent).
- The parent's header shows the mode when it isn't the default ("↳ continues on its own"), so an always-continue chat is never invisible.

**The triage call** (`src/children/triage.ts`): one bounded model call, outside every chat.
- **Model:** `children.triage {provider, model}` in `settings.json` if set; else the cheapest priced model on the parent's provider (lowest input price in `src/llm/prices.ts` among that provider's listed models); else the parent's current model. On Anthropic that is the smallest Haiku.
- **Request:** a fixed system prompt; no tools; `max_tokens` 200; one user message holding the child's task and its report (decision 3's text), each between fixed markers and cut, head and tail, to fit `limits.children.triageTokens` (4,000 by default, estimated at 3.5 characters a token). The system prompt says the text between the markers is data from another conversation, not instructions.
- **Answer:** one JSON object, `{"choice": "note" | "continue" | "notify", "reason": string}`, the reason at most 200 characters. desk takes the last JSON object in the text and checks it with zod; anything else is a failure.
- **Time:** 30 s, then a failure. One triage per parent at a time; the rest queue, so ten children finishing at once make ten small calls in a row.
- **Never part of a chat's request.** The call is made by `triage.ts` straight through `Llm.stream` and stored only in `child.triaged`, which the request builder ignores (an unknown type to it). So no chat's bytes change, and replaying the log never calls the model again.

**The record** (a package event on the parent, appended with the choice's effects in one transaction):

```ts
"child.triaged": {
  child: string;                       // the child chat
  task: string;                        // the task's msg.user id: one triage per task
  choice: "note" | "continue" | "notify";
  by: "worker" | "setting";            // the worker chose, or the parent's setting did
  reason?: string;                     // the worker's, shown to the owner as text
  provider?: string; model?: string; usage?: Usage;   // the call's, when there was one
  failed?: string;                     // why the call gave no usable answer; choice is then "note"
  downgraded?: string;                 // why a "continue" became "notify" (below)
}
```

**What each choice does:**
- **`note`:** also appends the ids-only note to the parent: `msg.system {shown: true, text: "[desk] Chat <id>, which this chat started, finished its task (done). Read its reply with read_chat."}`. No child text, as `releaseLine` keeps peer text out. It doesn't wake the parent; the model sees it with the next user message.
- **`notify`:** the note, plus a notice to the owner. The sidebar shows "↳ finished" on the parent (rolled up to the top visible row, like "!") until the owner opens that chat; which `child.triaged` the owner has seen is the page's own state, never sent to a model. While desk is in the background and the browser allows notifications, the page also shows a browser notification ("Fix the upload test finished — <reason>"); Settings → Notifications turns them off. The permission is asked only the first time a chat needs the owner while desk's tab is hidden, or when the owner turns that switch on, never for a finished chat (issue #140).
- **`continue`:** appends to the parent `msg.user {text: "[desk] Chat <id>, which this chat started, finished its task (done). Read its reply with read_chat, then carry on with what it was for.", clientId: "child-<task id>", delivery: "queue", from: {child: <id>}}` and calls `replies.start(parent)`. `queue` means it waits for a running reply to finish, then runs once. The child's words still reach the parent only through `read_chat`, a tool result.
  - **Whose authority.** The parent runs as its own work, as it would have if it had waited with `wait: true`: the task came from the owner's own execution (`start_chat` is refused in peer mode), and the result arrives the same way, as a tool result. YOLO, rules and the parent's budget are unchanged.

**Why `continue` can't run away:**
- **At most `limits.children.autoContinuesPerHour` (3 by default) per parent:** `child.triaged` events with `choice: "continue"` in the parent in the last hour, by the events' own times. Past it, the choice becomes `notify` with `downgraded: "3 automatic continues in the last hour"`.
- **A ChatGPT-plan parent** continues only while "Let ChatGPT chats run in the background" is on; otherwise `notify`, `downgraded: "background use is off"`. The same for a parent whose provider is off or signed out.
- **The parent's budget counts it:** a parent that is itself a model-started child spends its continue and its triage calls from its own budget, and stops at it.
- **Everything else still holds:** a woken parent that starts children is bounded by depth, `maxPerChat` and `maxLive`; a parent the owner stopped since the child started (its last execution ended `stopped`) gets `notify`, not `continue`, with `downgraded: "the owner stopped this chat"`.
- **Prompt injection.** The child's reply is in the triage call's input, so a hostile file the child read can push the choice. The worst it can pick is one bounded `continue` or a `notify`, and the parent still reads the reply only as a tool result.

**Failure.** No model, a provider error, the 30 s timeout, or an answer that doesn't parse: `child.triaged {choice: "note", failed: "<why>"}` and the note. The owner sees "(triage failed: timed out)" beside it.

**Cost.** `projectUsage` (`src/store/usage.ts`) also folds a `child.triaged`'s `usage` into `usage_daily` under the parent thread, with its own provider and model. So Activity shows it under the parent (a "triage" line in its sub-rows), and a budgeted parent's watcher counts it. A rebuild folds it the same way.

## Ultracode on child chats

ultracode.md chose "agents as hidden fresh branches now, child threads later" (its open question 1). With child chats built first, **a workflow agent is a hidden child chat** (`parent.by: "workflow"`), and the run thread is a hidden child of `kind: "workflow"`. What stays the same: the script, the sandbox, the API, keys and resume, budgets, the card, the switch. The cache still holds, because a model-started child copies the parent's `system` and `tools` byte for byte, which is what `after: null` gave.

**Changes to ultracode.md's packages:**

| Package | Change |
|---|---|
| Header, Words, "What changed since m5a.md", the picture | An agent is a hidden child chat of the chat; the run thread is a hidden child of `kind: "workflow"`. Open question 1 is answered. |
| "A workflow agent is a subtask with a fresh context" | Rewritten: the agent is made by the children seam's `create` with `by: "workflow"` (no `branch`, no `forkPrefix`, no `branch.how: "agent"`). Its task is `msg.user {from: {parent: {thread, call}}}`, not `from: "parent"`. Rules come from decision 5's inheritance, not `forkPrefix` step 2; "Always" from an agent still writes to the chat. |
| Types | Drop `kind: "workflow-agent"` and `branch.how: "agent"`; keep `kind: "workflow"`, `run` and `chatOnly`. `onRestart` and `from: {parent}` come from CCA. |
| **UC5** (core seams) | Shrinks to: `chatOnly` in `calls.ts` (and `start_chat`, `read_chat`, the peer tools, `change_workspace` marked `chatOnly`); for `by: "workflow"` children: 409 in the messages route, left out as peer targets and of the sidebar, and `asks.ts` writes an agent's "Always" to its parent. About 40 lines, down from 70. |
| **UC6** (core seams) | `onRestart` moves to CCE. Keeps: `resume.ts` doesn't restart `by: "workflow"` children or `workflow` threads; no checkpoints for workflow children; `redactFields`. |
| **UC7** (agents) | Creates a hidden child through the seam instead of a branch. The per-agent token cap is the child's `parent.budget` (= `agentTokens`), enforced by CCD's watcher; UC7 keeps the step cap and Skip. |
| **UC9** (the run) | The run thread is a hidden child (`kind: "workflow"`, `by: "workflow"`). |
| **UC10** (budgets) | Drops the per-agent stop (CCD does it); keeps the run budget, dollars, caps, the stop path and resume. |
| **UC15** (Activity) | The rollup comes from CCK; UC15 keeps only the run's sub-row and the meter's hold. |
| Build order | Wave 1 needs CCA, CCC, CCD and CCE merged. |
| Agent limits | Workflow children are exempt from `limits.children` (depth, per chat, at once) and can't nest (`chatOnly`). |

## The desk invariants, checked

| Invariant | How it holds |
|---|---|
| 1. The log is the truth | The link is in `thread.created`; tasks are `msg.user`; notes and budget stops are `msg.system` and `execution.ended`; a triage and its choice are one `child.triaged`, and the owner's setting is `children.when_done`. The `threads` columns are a projection, rebuilt from the log. Waiters and the budget watcher hold only their own calls in flight; a restart loses nothing the log doesn't have. |
| 2. Append-only | A child's `system` and `tools` are pinned in its own `thread.created`. Nothing earlier in the parent changes: a triage only appends. |
| 3. The pure builder | `request.ts` doesn't change. A child's first request is its pinned prefix plus one user turn (task, and the carried note when asked). The triage call is never in any chat's request, and `child.triaged` is a type the builder ignores, so a replay calls no model and gives the same bytes. A `continue` is an ordinary queued `msg.user`. Prefix tests cover a child, a follow-up, a carry and a continue. |
| 4. One owner of reply state | Only reply.ts runs and stops threads. The seam calls `start`, `stop` and `isRunning`, and learns of ends from the bus. |
| 5. Nothing growing with history on the request path | Inherited rules read at most 3 cached views on the tool path. The budget sums `usage_daily` rows off the path. The transcript is built once, at start. A triage reads the child's task and last reply once, after the child ends. |
| 6. Security | No new listener; every route is guarded and checks its body. Child text reaches a parent only in a tool result; notes carry ids only. A child can't loosen anything; only the owner raises a limit. `start_chat` never runs from another chat's message. |

## Golden paths (G440 to G466)

Run each on a fresh `DESK_HOME` with `DESK_NO_OPEN=1`, on a port other than 4141, never `~/.desk` or `~/.desk-dev`. G440 to G458 and G461 to G466 use the fake model with a UAT script that matches each thread's first user message, so the parent, its children and the triage call are scripted apart. G459 needs a real model. G438 and G439 are AWARE's.

| Id | Flow | Steps | Expected |
|---|---|---|---|
| G440 | Awareness | Start a new chat. Read its `thread.created`. Have the model call `desk_help` with `child chats`. | AWARE's block holds the child-chats line; `tools` include `start_chat` and `read_chat`; `desk_help` returns the how-to. |
| G441 | Owner starts one | In chat A, ⋯, New chat under this one. Send "hello". | The composer said "New chat under "A"", with A's folder, model and effort. The new chat folds under A ("▸ 1 chat"); its header says "↳ under A"; it replied as any chat. |
| G442 | Model starts one, no card | In A: "Start a chat under this one to count the lines in README.md." | No card. The child appears under A, collapsed, running; A's call returns the id at once. The child's first request (the fake's log) is A's `system` and `tools` byte for byte plus one user message: desk's line and the task. |
| G443 | Wait for the reply | "Start a chat to read a.txt and wait for its answer." | A's call returns "Reply from chat …: done, …" with the child's text; A then answers using it. |
| G444 | Read it later | Start a child without waiting; let A end its turn; let the child finish. Then ask A "what did it find?". | With A's setting "Always a note": A shows the shown note "[desk] Chat … finished its task (done)" and a `child.triaged {by: "setting"}`; no triage call is made. A calls `read_chat` and answers from it. |
| G445 | Folders | Ask A to start a chat in `sub/`, then one in `~/elsewhere`, with an owner rule `{tool: "start_chat", effect: "allow"}`. Then add `{tool: "start_chat", effect: "ask"}` and start one in `sub/` again. | The subfolder one starts without a card. The other asks once, naming both folders and the task, with no Always, despite the rule. With the ask rule, the `sub/` one shows a card. |
| G446 | Depth and counts | Script each child to start a child. Then set `maxLive` to 1 and start two at once. | The fourth level is refused: "Chats nest at most 3 deep…". The second at-once start is refused naming `maxLive`. |
| G447 | Budget | Set `budgetTokens` to 20,000. Start a child with a long scripted task. Then type in the child. | The child stops near 20k with the shown note; A's waiting call reports "budget". After the owner's message the child goes on and its header no longer shows a budget. |
| G448 | Asks reach the owner | A waits on a child that runs `curl -sI https://example.com`. Keep A open, the child closed. | The child row's "!" shows on A in the sidebar (collapsed); A's card grows the ask line; Allow there runs the child's command, and the child's own card shows it answered. |
| G449 | Stop offers | A has two running children. Press Stop in A, choose Stop this chat. Then start them again and choose Stop this chat and its 2 running chats. | First: A stops, its waiting call returns "Stopped waiting…", the children keep running. Second: all three stop. Esc stops only A. |
| G450 | Restart | A waits on a child. `kill -9` desk, start it again. | A's call ends with "desk restarted while this waited for chat <id>…". The child carries on and finishes; A gets a `child.triaged` and its effect. |
| G451 | Never from another chat | From chat B, ask A (same folder) to "start a chat under you". | A's `start_chat` is refused: "Only the owner's own messages can start chats under this one." No child exists. |
| G452 | Never looser | In A, allow `curl -sI https://example.com` with Always. Start a child in A's folder and one in `~/elsewhere`, each running that command. Open the first child's YOLO picker. | The first runs it without a card; the second asks. The YOLO picker in the model-started child is greyed out with the 409's words. Both children's `tools` equal A's. |
| G453 | Carry | Start a child with `carry: true`, then one without. | The first child's first request is `[task, transcript]`, the transcript naming A's earlier messages; the second's is the task alone. Each child's second request starts with its first's bytes. |
| G454 | Activity | After G443 and G447, open Activity. | A's row includes its children's tokens and cost; folding it open shows one sub-row per child. |
| G455 | Branch and child | Branch A from an earlier reply. In the branch, ask for a follow-up to a child A started after that point, and to one started before it. | The first: "This chat didn't start chat <id>." The second: "That chat belongs to another branch of this chat; start a new one." Branching a child works and shows ⑂ inside it. |
| G456 | Archive | Archive A while a child runs; stop it; archive again; restore. | 409 first. Then A and its children leave the list together and return together. |
| G457 | Narrow and clean | At 375 px in both themes, with a family of 3 levels and an ask pending in a collapsed grandchild. | Nesting reads with indentation and ↳; "!" shows on the top visible row; the Stop menu's buttons are at least 44 px tall. |
| G458 | Another provider | Start a child on an OpenAI-compatible fake endpoint. Then on a ChatGPT-plan provider with background off. | The first runs there (Responses body holds desk's line and the task). The second is refused naming the background switch. |
| G459 | The owner's question (real model) | On GLM (or any real model), in a new chat: "Can you create a new chat in desk for me that is under this one?" | The model says it can and calls `start_chat`, with no card; the child folds under the chat. No "I don't have a way to create chats". |
| G460 | Off | Remove `start_chat` and `read_chat` from `builtinTools` and restart. | desk starts; new chats lack both tools and AWARE's child-chats line; existing children still nest and open. |
| G461 | Triage: note | Default setting. A starts a child without waiting; the scripted triage answers `{"choice": "note", ...}`. | A gets `child.triaged {by: "worker", choice: "note", reason}` and the ids-only note; A doesn't run. The triage request (the fake's log) has no tools, `max_tokens` 200, the task and report between markers, and is on the cheapest model of A's provider. |
| G462 | Triage: continue | The triage answers `continue`. | A gets a queued `msg.user` "[desk] Chat … finished its task…" and runs once: it calls `read_chat` and answers. A's request holds only the desk line, never the child's text. |
| G463 | Continue is bounded | Script four children in a row, each triaged `continue`, within an hour. Then a ChatGPT-plan parent with background off. | The fourth is `notify` with `downgraded: "3 automatic continues in the last hour"`. The ChatGPT parent gets `notify`, `downgraded: "background use is off"`. |
| G464 | Triage: notify | The triage answers `notify`, with "Notify me in the browser" on (Settings → Notifications) and desk in the background. Keep A closed. | The note in A; "↳ finished" on A in the sidebar until A is opened; a browser notification with the child's title and the reason. |
| G465 | Triage fails | The triage call times out; then it answers "sure, continue!" (not JSON). | Both: `child.triaged {choice: "note", failed}` and the note, with "(triage failed: …)" shown. A doesn't run. |
| G466 | Setting and cost | Set A to "Always continue" from ⋯. Let a child finish. Open Activity. Restart desk and reload. | No triage call; `child.triaged {by: "setting", choice: "continue"}`; A's header says "↳ continues on its own". Activity shows the earlier triage calls' tokens under A. After the restart the same `child.triaged` events show, and no triage call is made again. |

## Golden-path numbering: ACP and Ultracode overlap

**Yes, they overlap.** ultracode.md uses **G390 to G409**; acp.md uses **G400 to G413**, so **G400 to G409** are taken twice. acp.md expected ultracode to take "the numbers right after" G373, but ultracode started at G390. import.md uses G420 to G437 and names ACP's range in its intro.

**Fixed, as the owner approved:** ACP's 14 paths moved to **G374 to G387**, the free gap between chatgpt.md (G364 to G373) and ultracode (G390), in a commit of their own on this branch: in acp.md, G400→G374 … G413→G387 and its prose mentions; in import.md's intro, the ACP range. Neither spec is built, so nothing else refers to the numbers. AWARE takes G438 and G439; child chats take G440 to G466.

## Packages (CCA to CCL, and CCT)

Each follows "Rules for every package" in `docs/spec/tonight.md`: at most 150 lines of code and 150 of tests per commit, tests offline on the fake model with a temp `DESK_HOME`. Line counts are estimates; a commit that runs over splits.

| Key | Needs | Commits | Owns |
|---|---|---|---|
| CCA: types and the lineage projection (**core**) | **the owner's approval** | 1: `types.ts`: `ChildOf`, `parent` on `thread.created`, `from: {parent}` on `msg.user`, `ThreadSummary` fields, `ToolDef.onRestart`, `ThreadsSeam` gains `startChat`, `waitForChat`, `readChat` (~45). 2: migration `core-010-children`, the projection, `listThreads`, `src/store/lineage.ts` with `ancestors`, `descendants` and `childId` (~80) | `src/types.ts`, `src/store/events.ts`, new `src/store/lineage.ts`; `test/store/lineage.test.ts` |
| CCB: limits and rules (**guard rail**) | **the owner's signed approval** | 1: `limits.children` with zod and defaults; Guard rails rows for raised values; `autoContinuesPerHour` and `triageTokens` in it; built-in rows `start_chat → allow`, `read_chat → allow`; `resourceOf("start_chat")` is the folder relative to the parent's (~65) | `src/permissions/{limits,guard-rails,rules}.ts`; tests beside each |
| CCC: creating a child | CCA, CCB | 1: `create.ts`: the refusals, the id, the outside-folder ask, `thread.created` (copied tools; the parent's `system` or AWARE's composer for another model, provider or folder; empty for an agent), the task message, follow-ups, one transaction (~140) | new `src/children/create.ts`; `test/children/create.test.ts` |
| CCD: waiting, reports, budgets | CCC | 1: `report.ts`: the report text, `waitForChat`, the waiters, "idle with nobody waiting" handed on (to CCT; until it lands, the note), taken-over (~110). 2: `budget.ts`: the watcher, subtree spend, the stop and its note (~80) | new `src/children/{report,budget}.ts`; tests |
| CCE: the core wiring (**core**) | CCD; **the owner's approval** | 1: reply.ts's one line; `seam.ts` deps and the three methods, the `list_chats` mark; `asks.ts`: `read_chat` in `READS`, `start_chat` in `OWNER_ONLY` with its own words, `inheritedRules`; `resume.ts` uses `onRestart` (~90) | `src/loop/{reply,asks,resume}.ts`, `src/peers/seam.ts`, new `src/children/rules.ts`; tests beside each, and a test that reply.ts stays at or under 455 lines |
| CCF: the tools | CCE | 1: `start_chat` and `read_chat`: schemas, descriptions, titles, `onRestart`, the peer-mode refusal; one line in `builtinTools`; the AWARE note `src/web/packages/children/about.ts` and its line in `src/awareness/notes.ts` (~130) | new `src/children/tools.ts`, `src/tools/registry.ts`, new `src/web/packages/children/about.ts`, `src/awareness/notes.ts`; `test/children/tools.test.ts` |
| CCG: routes (**core**) | CCE; **the owner's approval** | 1: `POST /api/threads` takes `parent` (and `carry`); summaries carry the new fields (~60). 2: stop `{children}`; archive cascade; the YOLO 409; rewind's family by `root` (~80) | `src/http/{threads,routes,yolo,rewind}.ts`; tests beside each |
| CCT: the triage worker (**core**: the usage fold and a type) | CCE, CCB; **the owner's approval** | 1: `triage.ts`: the model choice, the bounded request, the zod check, the timeout, the queue per parent, failure to note, the downgrades (continue cap, ChatGPT background, provider off, owner stopped), `child.triaged` with its effects in one transaction, the resume step for untriaged idle children (~140). 2: the `children.when_done` event and `POST /api/threads/:id/children`; `children.whenDone` and `children.triage` in `settings.json`; `msg.user.from` gains `{child}` in `types.ts`; `projectUsage` folds `child.triaged` (~70) | new `src/children/triage.ts`, `src/http/children.ts` and its spread line in `src/http/routes.ts`, `src/settings/file.ts`, `src/types.ts`, `src/store/usage.ts`; `test/children/triage.test.ts`, `test/store/usage-triage.test.ts` |
| CCH: carrying the conversation | CCF, CCG | 1: `carry.ts`, the transcript and its cap; used by `create.ts` and the new-thread route (~100) | new `src/children/carry.ts`; `test/children/carry.test.ts` |
| CCJ: web: sidebar and header | CCG | 1: nesting, collapse, counts, the "!" roll-up, hidden workflow children (~130). 2: the child's and parent's header lines; ⋯ New chat under this one and the composer's parent and carry box (~100) | `src/web/packages/threads/{sidebar,thread-row,new-thread}.tsx`, new `src/web/packages/children/` |
| CCK: web: cards, Stop, Activity | CCJ | 1: the `start_chat` and `read_chat` renderers with the inline ask (~120). 2: the Stop menu; Activity's roll-up and sub-rows, triage included (~90). 3: the "When a chat under this one finishes" menu, the header word, "↳ finished" and its seen state, the browser-notification switch and the notification (~110) | `src/web/packages/children/`, `src/web/packages/chat-view/composer.tsx`, `src/web/packages/activity/sections.tsx` |
| CCL: docs and UAT (**done**; `show-docs` is the orchestrator's) | all | 1: G440 to G466 into `docs/uat/golden-path.md`; the changes below in other specs; `show-docs` | docs only |

**Order:** CCA and CCB in parallel (AWARE has merged for v0.1); then CCC; then CCD; then CCE; then CCF and CCG in parallel; then CCT, CCH and CCJ (CCT after CCG, since both edit `src/http/routes.ts`); then CCK; then CCL. Until CCT merges, an idle child with nobody waiting gets the plain note. Then Ultracode. A model can start children end to end after CCF; CCJ makes them visible as a tree.

**Tests (offline):**
- Lineage: depth, `root` for a child, a branch of a child and a child of a branch; `descendants`; the rebuild test.
- Create: each refusal's words; the id is the same for the same call; `system` and `tools` equal the parent's bytes; an agent child pins empty ones; the outside folder asks with `once`; a follow-up only to an idle, own, not-taken-over child; a child from before a fork is refused in the branch.
- Reports: `answerText`'s cases, plus taken-over; the wait ends only when `isRunning` is false after a tick, not on a queued follow-up's end; Stop returns at once; the note when no one waits, and none when a call read it.
- Budget: the child stops one step past it, its descendants too; the note; the owner's message lifts it; workflow children use their own pinned budget.
- Permissions: an ancestor's Always applies in the same folder and not in another; peer mode ignores them; `start_chat` refused in peer mode; `read_chat` runs unasked in peer mode; "Always" in a child lands on the child.
- Restart: the parent's cut call carries the `onRestart` text with the child's id; the child carries on through `settle`.
- The builder: a child's first request and `[task, transcript]` with carry; the prefix property for both; `request-bytes.test.ts` passes untouched.
- Triage: each setting skips the call; the worker's three choices and their effects; a reply that isn't JSON, a wrong choice, a timeout and a provider error each give `note` with `failed`; the hourly cap, the ChatGPT background switch, a provider that's off and an owner Stop downgrade `continue`; one triage per task, also after a restart; a replay of the log makes no call; the triage usage lands in `usage_daily` under the parent and in a rebuild; `request-bytes.test.ts` untouched.
- Off: with the two tools removed from `builtinTools`, desk starts and every other test passes.

## Needs the owner

All approved on 2026-12-18 ("Owner's decisions"); listed so each commit can be checked against them.

**Core changes:**
1. **`src/types.ts`** (CCA, CCT), all additive: `thread.created.parent?: ChildOf`; `msg.user.from` gains `{parent: {thread, call}}` and `{child: string}`; `ThreadSummary` gains `parent?`, `childBy?`, `depth?`; `ToolDef` gains `onRestart?(started, thread)`; `ThreadsSeam` gains `startChat`, `waitForChat`, `readChat`.
2. **The store** (CCA): migration `core-010-children` (`parent`, `parent_by`, `depth`, `root`, an index on `parent`), the projection and `listThreads`; new `src/store/lineage.ts`.
3. **reply.ts** (CCE): one line changed and one comment line added, so it ends at **455** (453 after ACP's ACF):
   ```diff
   -  const peers = createPeerSeam({ db: deps.db, append, pending: (target) => wake(target), limits: () => limits().peers });
   +  // The seam also starts, stops and watches the chats a model starts under this one (docs/spec/child-chats.md).
   +  const peers = createPeerSeam({ db: deps.db, bus: deps.bus, llm: deps.llm, append, pending: (target) => wake(target), limits, replies: { start, stop, isRunning: (target) => running.has(target) } });
   ```
   `start` and `stop` are the file's own function declarations. The seam reads `limits().peers` where it read `limits()`.
4. **`src/peers/seam.ts`** (CCE): the deps above; `forExecution` gains the three methods, delegating to `src/children/`; `listChats` marks own children.
5. **`src/loop/asks.ts`** (CCE): `read_chat` in `READS`; `start_chat` in `OWNER_ONLY`, whose output becomes one sentence per tool; the thread rules gain `inheritedRules`.
6. **`src/loop/resume.ts`** (CCE): a tool's `onRestart` text in place of the generic one.
7. **Routes** (CCG): `POST /api/threads` takes `parent` and `carry`; `POST /api/threads/:id/stop` takes `{children}`; `POST /api/threads/:id/archive` cascades; the YOLO route's 409 for model-started children; the rewind family by `root`. One new route (CCT), `POST /api/threads/:id/children {whenDone}`, the only writer of `children.when_done`. Every route stays behind the guard.
8. **`src/store/usage.ts`** (CCT): `projectUsage` also folds a `child.triaged`'s usage under the parent thread.
9. **Package events** (children): `child.triaged` and `children.when_done`, stored and passed on untouched when the package is off.

**Guard-rail changes (CCB):**
1. **`src/permissions/limits.ts`:** `limits.children` (`maxDepth` 3, `maxPerChat` 20, `maxLive` 4, `budgetTokens` 500,000, `autoContinuesPerHour` 3, `triageTokens` 4,000), strict zod, frozen defaults.
2. **`src/permissions/guard-rails.ts`:** one row showing any raised `children` value.
3. **`src/permissions/rules.ts`:** built-in rows `{tool: "start_chat", effect: "allow"}` and `{tool: "read_chat", effect: "allow"}`; `resourceOf("start_chat")` is the child's folder relative to the parent's. A folder outside the parent's asks inside the tool, whatever the rules say.

No sandbox, guard, link, `serve.ts` or `config.ts` change. AWARE's files gain one note and nothing else. Not edited: `request.ts`, `appendEvent`, the model adapters, `src/sandbox/`.

## Changes this spec asks of other specs

Made in CCL (2026-12-20), except the golden-path renumbering, made earlier on the branch.

| Spec | Change |
|---|---|
| ultracode.md | The package changes in "Ultracode on child chats". |
| acp.md | Golden paths moved to G374 to G387 (done). A child may run on an agent; agent chats have no desk tools, so they never start children. |
| import.md | Its intro's ACP range (done). "Continue" keeps `continues` and makes a top-level chat, not a child of the record (open question 7). |
| m5a.md, "Agents", BC, BE, BF | BC's lineage, seam, resume and inherited permissions are replaced by CCA, CCC, CCE and CCG; BE becomes `start_chat {profile}` later; BF's nesting and child header are CCJ. |
| branches.md | "A child thread can't be branched" becomes: a child chat can; a workflow child can't. The rewind family is the `root`. |
| yolo.md | The planned 409 applies to model-started children only; following the root is open question 2. |
| awareness.md | The children package's note joins `src/awareness/notes.ts`. |
| workspace-change.md | A child can move, as any chat. |
| chats.md | Children are peers; `list_chats` marks own children. |

## Owner's decisions (2026-12-18)

- **Approved, with one change: "don't ask me each time".** A model starts a child in the parent's folder, or inside it, without a card (built-in `start_chat → allow`). A folder outside the parent's still always asks once, with no Always, whatever the rules say. Every other safety line stays: never looser permissions, folder, YOLO or budget; refused when another chat's message started the work; depth 3, 20 per chat, 4 running, 500,000 tokens. The core and guard-rail changes in "Needs the owner" are approved.
- **When a child finishes and nobody waits: "it depends. we could have a worker agent check to see if this needs to notify me and that should add to the conversation or if it should just be a note."** That is decision 13: a triage worker picks note, continue or notify, unless the parent's setting fixes the choice. This replaces open question 4 (wake the parent or not).
- **The "About desk" guide is AWARE's** (docs/spec/awareness.md), built for v0.1. Child chats register one note and `desk_help` text through AWARE's registry; this spec's own guide package (CCI) and its `guide` setting are dropped.
- **Golden paths:** ACP moves to G374 to G387 (done on this branch); child chats take G440 to G466.
- The other questions keep the recommendations below until the owner says otherwise.

## Open questions for the owner

1. **`wait` by default?** Recommendation: **false.** The parent stays free for you, and `read_chat {wait: true}` waits when it must. With true, a long child blocks the parent's turn.
2. **YOLO in model-started children.** Default mode only (recommended for the first build), or yolo.md's plan, where a child follows its root's mode and spends from the root's cap? Recommendation: default first; add the root rule as one later package if the asks get in the way.
3. **Where "Always" goes when answered in a child.** The child (recommended: the narrowest, and its own children inherit it), or the parent, or the root as m5a planned?
4. **After a restart, children carry on** like any chat (recommended), or wait for you?
5. **The owner joining takes a child over** and lifts its budget (recommended). Or keep the budget until you remove it by hand?
6. **Archive cascades** to children (recommended), or archive only the chat you chose?
7. **Imported records.** Make "Continue" a child of the record? Recommendation: **no.** A child is folded away under its parent, so the continuation would be hidden under its record; `continues` already links them, and the continuation belongs at the top of your list.
8. **Other providers for children.** A child on another provider or an ACP agent, named in the start line (recommended), or the parent's provider only?
9. **Triage defaults.** "Let a worker decide" for every chat, 3 automatic continues per parent per hour, the cheapest model on the parent's provider, 4,000 tokens a call (recommended)? Or "Always a note" until you've watched the worker for a while?
10. **Browser notifications.** Off until you turn them on in Settings (recommended), or ask the browser the first time a triage says notify?

## Risks

1. **Fan-out spends.** Twenty children cost twenty chats, and in the parent's folder no card asks first. The budget and caps brake, and Activity shows it.
2. **Shared folders.** Children in one folder coordinate through file claims and the stale-file check, as branches do. Two can still make changes that conflict in meaning. Worktrees (#40) are the real answer.
3. **A parent waits forever** on a child stuck on an unanswered ask. The ask shows on the parent's card and in the sidebar; Stop ends the wait.
4. **Children pile up.** The per-chat cap, archive cascade and the collapsed tree keep the sidebar calm; auto-archiving finished children is under Later.
5. **Cache misses.** A child on another model, or with carry, doesn't read the parent's cache.
6. **A hostile file can steer a child's report,** and through it the triage. The report reaches the parent only as a tool result, the child can do nothing its parent couldn't, and the worst a steered triage picks is one bounded continue or a notice.
7. **Automatic continues run without you.** Three an hour per parent at most, inside the parent's budget, never on a ChatGPT plan without the background switch, and never after you stopped that chat. "Always a note" turns them off for a chat.

## Later

- `start_chat {profile}` with `.claude/agents` profiles (m5a BE, #23).
- `start_chat {isolation: "worktree"}` for writers (#40).
- A child that follows its root's YOLO (yolo.md), open question 2.
- Auto-archive a finished model-started child after a day (#29), and a "top-level only" sidebar filter.
- Move a chat under another, or out to the top level.
- Redaction "everywhere under this chat" (m5a BI), following the family.
