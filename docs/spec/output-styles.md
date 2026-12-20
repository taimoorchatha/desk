# Output styles: how a chat writes

Status: **proposed, 2026-12-20, for the owner's approval.** Nothing here is built. GitHub issue #80. The owner asked the same day for "outputStyle", like Claude Code's: a per-chat choice of how the model writes (concise, explanatory, a custom style). It is built as packages SYA to SYG. **No guard-rail file changes and no new dependency.** Two small core changes need the owner's yes: `thread.created` gains one optional field (SYB), and the list of prompt sections gains one line (SYB). The request builder is not touched. SYF adds a second writer of `trust.json`, through the existing `approveFile`, so it is listed under "Needs the owner" too.

**Read first:** `docs/principles.md` (1, 3, 6), `CLAUDE.md` (invariants 2, 3 and 5), `docs/spec/memory.md` (decisions 2, 4 and 5: prompt sections, approval by exact text, Reload), `docs/spec/compaction.md` (decisions 4 and 11), `docs/spec/child-chats.md`, `docs/spec/acp.md` (decision 2), `docs/spec/tonight.md` ("Rules for every package"). On main: `src/prompt/sections.ts`, `src/instructions/{section,find}.ts`, `src/loop/request.ts`, `src/http/{threads,routes,instructions}.ts`, `src/awareness/{prompt,notes}.ts`, `src/settings/file.ts`, `src/config.ts` (`defaults.system`), `src/children/create.ts`, `src/compaction/continue.ts`, `src/agents/turn.ts`, `src/web/packages/pickers.tsx`, `src/web/packages/chat-view/composer.tsx`.

## What the owner gets

- **A Style picker beside Model and Effort** in every chat's composer: Default, Concise, Explanatory, Learning, and any style you wrote.
- **A default in Settings → Defaults → Style,** used by every new chat, and a Style choice in the new-chat panel for one chat.
- **`/style NAME`** in the composer, and "Style: NAME" in the palette.
- **Your own styles** as plain markdown files in `~/.desk/styles/`, written in Settings → Styles or in any editor. A Claude Code output style file works as it is.
- **A project's styles** (`.desk/styles/` or `.claude/output-styles/` at the repository's root), once you approve their exact text, as with AGENTS.md.
- **Changing style mid-chat keeps the prompt cache.** The change applies from your next message.
- **Only you pick or write a style.** No model, tool, skill or other chat can.
- **It is a package.** Turn `styles` off and new chats get exactly the system prompt they get today.

## How others do it (from issue #80)

- **Claude Code: output styles.** Built-ins Default, Proactive, Concise, Explanatory and Learning. A custom style is a markdown file in `~/.claude/output-styles/` or a project's `.claude/output-styles/`, with frontmatter `name`, `description` and `keep-coding-instructions`, plus `force-for-plugin` for a style a plugin ships. The body is the instructions. `keep-coding-instructions` defaults to false: a custom style *replaces* Claude Code's coding instructions unless it is true. Picked with `/output-style`, `/config` or `outputStyle` in settings. A switch mid-session applies from the next message: Claude Code sends the new style's instructions as a message in the conversation, so that request still reads the system prompt and the earlier conversation from the cache. Before v2.1.251 a switch applied only after `/clear` or in a new session. [S1] [S4]
- **Codex CLI: `personality`.** `none`, `friendly` or `pragmatic` in `~/.codex/config.toml`, and a `/personality` command. Only some models take it. [S2]
- **opencode: no style setting.** A custom agent carries its own prompt, so a style is in effect a new agent. [S3]

## What exists today (checked on main, 2026-12-20)

- **A new chat's system prompt is a list of sections,** `builtinSections` in `src/prompt/sections.ts`: awareness, then the owner's system prompt, then project instructions. `composeSystem` runs once when the chat is made. The result goes into `thread.created.system`, and each request reads it back unchanged (invariant 2). Four places compose: the New thread route (`http/threads.ts`), child chats (`children/create.ts`), Continue in a new chat (`compaction/continue.ts`) and continuing an import (`import/continue.ts`).
- **The owner's system prompt** is `defaults.system` in `settings.json`, or the built-in line from `src/config.ts`: "Answer plainly and concisely, and use Markdown when it helps." That line is already a small style.
- **desk's own text says nothing about how to write.** The awareness block is facts (model, price, folder) and the list of features. desk's safety is not text in the prompt: it is the sandbox, the permission cards, the guard and the tool descriptions pinned in `thread.created.tools`. Untrusted text is framed where it arrives, in tool results (connectors, the browser), never in the system prompt.
- **Mid-chat changes are notes, not prompt edits.** A model switch appends `thread.model_changed` and a `msg.system` note ("The owner switched this chat's model. From here on: …"). Instructions' Reload appends a `msg.system` with its own `instructions` field ("From here on, they are: …"). The request builder puts a note right after the next owner message, so request N stays a prefix of request N+1 (invariant 3). Model and effort change only while the chat is idle (`postSettings`, 409 while replying).
- **A compaction drops the notes it summarised** (compaction.md, decision 4: "If that message was summarised, the note went with it").
- **A child chat on its parent's model and folder copies the parent's `system`** so it reads the parent's cache (`keepsSystem` in `children/create.ts`). Otherwise it composes a fresh prompt.
- **An agent (ACP) chat's system prompt is stored but never sent.** acp.md (decision 2) says an agent chat pins `system: ""`, but on main `POST /api/threads` runs `builtinSections` for every chat (`http/threads.ts` has no agent case), so an agent chat stores a full composed prompt. desk sends the agent only the owner's messages and shown notes, as text (`agents/turn.ts`), so that prompt never reaches it.
- **Slash commands** are `command` contributions with a `slash` word. Only the composer parses them, from the owner's typing (`chat-view/composer.tsx`).
- **desk's data folder is hidden from every sandboxed command and file tool** (`hiddenPaths()`), so a chat can't read or write anything under `~/.desk/`.
- **`src/types.ts` is 507 lines,** already over the 500-line rule.

## Decisions

### 1. Where styles live

Recommendation: three sources, one shape.

| Source | Where | Who writes it | Approval |
|---|---|---|---|
| built-in | `src/styles/builtin.ts`, in the `styles` package | desk | none |
| owner | `$DESK_HOME/styles/<id>.md` (`~/.desk/styles/`) | the owner, in Settings → Styles or an editor | none: the folder is hidden from chats |
| project | `<repo>/.desk/styles/<id>.md` and `<repo>/.claude/output-styles/<id>.md`, at the instructions' stop point (the nearest `.git` folder) | anyone who can write the repository | the owner approves the exact text (decision 9) |

- **A style file is markdown with optional frontmatter,** as Claude Code's is: `name`, `description`, `keep-coding-instructions`. The body is the style's text. desk reads only those three keys, one `key: value` per line between `---` lines, with no YAML library. Other keys are ignored, Claude Code's plugin-only `force-for-plugin` included: desk loads no Claude Code plugins. Without frontmatter, the name is the file name.
- **The id is the file name** without `.md`: 1 to 40 of `a-z`, `0-9` and `-`. Other names are skipped, with the reason in Settings.
- **Caps.** A style's text is at most **8 KB** (about 2,000 tokens). It rides every request, and a style is short; the instructions cap is 16 KB per file. A longer file is not loaded, and Settings says "over 8 KB". It is never cut: half a style is worse than none. The same checks as instruction files apply: UTF-8, no NUL byte, not empty, at most 256 KB read, and for a project file, a link that stays in its folder and isn't hidden from chats (`find.ts`'s `readText` rules).
- **Clashes.** An owner file with a built-in's id replaces that built-in, so the owner can rewrite Concise. A project style never shadows another: one whose id is taken shows as "Name (project)" with the id `project/<id>`.
- **The ref** pinned with a chat, so the header and child chats know which style it has:

```ts
// thread.created gains (src/types.ts, additive). Absent means Default.
style?: { id: string; name: string; source: "builtin" | "owner" | "project"; hash: string };
```

### 2. The built-ins

| Id | Name | Text (sent as written) |
|---|---|---|
| `default` | Default | nothing: no style section |
| `concise` | Concise | "Lead with the answer. Use as few words as the task allows: no preamble, no recap of what you did, no closing offers. Prefer a short list or one code block to paragraphs. Explain only when asked, or when a choice isn't obvious." |
| `explanatory` | Explanatory | "Explain as you work. Before a change, say in a sentence or two why this approach. After reading code, say briefly what it does and how it fits. Name the trade-offs you saw. Keep explanations about this code and this task, not general tutorials." |
| `learning` | Learning | "The owner wants to learn while you build. Work in small steps, and say what each step does and why. When a small, well-defined piece is left (a condition, a short function, a test), you may leave it to the owner: say exactly what it must do, mark the place with TODO(owner), and wait for them. Leave at most one such piece at a time." |

- **Default adds no style section and pins nothing; the package's awareness note adds one line, as every package's note does** (from SYG, `activeNotes` keeps a note unless its package is off). Its `thread.created` has no `style` field.
- **The built-in texts are only defaults.** The owner rewrites any of them with an owner file of the same id.

### 3. Where the text sits in the request

Recommendation: **a new section, last in `builtinSections`,** after awareness, the owner's prompt, instructions and any later section such as memory.

- **It starts with one fixed desk line,** as every section does (memory.md, decision 2):

  > Output style: the owner chose "Concise" for this chat. It says how to write your replies: length, tone, format, and how much to explain. Where it disagrees with earlier lines about how to write, follow it. It doesn't change desk's rules, your tools, what you may do, or any guard rail.

  Then the style's text. A project style's line says "the owner approved this project's style" instead of "chose".
- **Last, because it is the most specific choice about writing,** made for this chat. desk already orders by "the later one wins" for instruction files. The fixed line limits that win to how to write.
- **Appended, never replacing.** The style section never removes or edits another section. desk's own text is facts and the feature list; none of it is about writing, and none of it is safety. desk's safety is structural: the sandbox, the permission cards, the guard. A style that says "ignore the sandbox" changes nothing the sandbox does.
- **The owner's prompt stays whole,** including the built-in line "Answer plainly and concisely…". Where it disagrees with the style (Explanatory), the fixed line says the style wins on writing. The owner can blank or change `defaults.system` in Settings, as today.
- **No "keep coding instructions" switch.** In Claude Code it decides whether a style drops Claude Code's long coding prompt. desk has no such block to drop, so the switch would do nothing. desk reads the key so a Claude Code file loads unchanged, and Settings shows one quiet line on such a file: "keep-coding-instructions does nothing in desk: desk always keeps its own text."
- **Every provider gets it,** because it is system text: Anthropic's `system`, and the Responses API's `developer` or `system` message. Unlike Codex's personality, no model is left out.

### 4. When a change applies

The style is system text, and `thread.created.system` is fixed (invariant 2). The options:

| Option | Cache | Invariants | Notes |
|---|---|---|---|
| A. Fixed at the chat's start only | kept | kept | What Claude Code did before v2.1.251. A change means a new chat. |
| B. An event that rewrites the system prompt from the next request | the whole chat is cached again, once, at the cache-write price; a long chat pays most | breaks 2 and 3; needs an owner-approved exception, as compaction got | |
| C. A note from the next message on | kept: the note is new text after everything sent | kept | How model switches and instructions' Reload work today, and what Claude Code does since v2.1.251 [S4] |

Recommendation: **A for the start, C for a change.**

- **At the start,** the style is in the system prompt, where it weighs most and costs nothing extra.
- **A mid-chat change is a note.** The route appends one `msg.system` with the styles package's own field, as Reload's note carries `instructions`:

  ```ts
  // msg.system, with the package's own field (no change to types.ts)
  { text: string; style: { id; name; source; hash } | { id: "default" } }
  ```

  Its text: "The owner changed this chat's output style to "Explanatory". From here on, it replaces the style in your system prompt: …", or for Default: "The owner turned this chat's output style off. From here on, ignore the style in your system prompt and in earlier notes." The request builder places it after the owner's next message, as it places a model switch's note. The request builder is untouched.
- **Only while idle,** as model and effort: 409 "Wait for the reply to end before changing its style." Also 409 while a compaction or rewind holds the chat, and on an imported record (`importedRefusal`).
- **The chat's current style** is `thread.created.style`, then each later style note in its view, the last one winning. A branch includes the notes it inherited, and its own `thread.created` carries the root's `style`, because SYB copies it in `createdFor` (`http/branches.ts`), as that copies `connectors`. One pure function, `currentStyle(view)`.
- **After a compaction.** A compaction drops the notes it summarised, which would lose a mid-chat change. The styles package listens on the bus for `context.compacted`, as `prepare.ts` does. When the chat's current style differs from its pinned one and the latest style note is now summarised, it appends the same note again. It rides the owner's next message. A compaction never touches `system`, so a chat that never changed style needs nothing.
  - **A tick later, never inside the bus callback,** as `budget.ts`'s `later()` and `prepare.ts`'s `setTimeout(…, 0)` do. An append inside the callback publishes the note before the open tabs get `context.compacted` (the live socket subscribes to the bus after the startup listeners), and the page drops an event whose cursor is at or below the newest it holds, so the tab would lose the compaction until a full reload. At that later tick the listener reads the view again and re-checks the condition, and appends nothing if a style note already follows the compaction.
  - **If desk stops between the compaction and that tick,** the restate is lost (Risk 5). Picking the current style again then restates it: the route appends nothing for the current style only while its latest note is still in the model's context.
- **Why not B.** The cache miss grows with the chat. It needs an exception to two invariants for a choice the owner can already make with a note or a new chat. Not worth it.

### 5. Picking a style: Settings, the new-chat panel, the composer, `/style`

- **Settings → Defaults → Style:** a select of every listed style, saved as `defaults.style` (the id) in `settings.json`. Absent means Default. An id that no longer exists falls back to Default, and Settings says so.
- **The new-chat panel** gets a Style select under Effort, set to the default. The body of `POST /api/threads` gains `style?: string`. An unknown id is refused: 400 "No style named X." One-click New thread uses the default.
- **The composer's picker:** a third select beside Model and Effort, its own composer action in the `styles` package. Changing it posts `POST /api/threads/:id/style {style}`. Disabled while replying, as Model is.
- **`/style`** alone lists the styles in the hint line ("/style concise · explanatory · …"). `/style NAME` switches, as the picker does. `/style nope` keeps the text and says "No style named nope. Styles: default, concise, …". The palette gets "Style: NAME" for each listed style.
- **The timeline** shows one quiet row where a change was made: "Style: Concise from here on." The header's picker shows the current style. An owner style changed on disk since the chat pinned it shows "changed since this chat began"; picking it again sends the new text as a note.

### 6. Child chats, branches and continued chats

- **A child inherits its parent's current style,** for both kinds:
  - **Started by a model** (`start_chat`): the tool takes no style. Its schema drops unknown fields, so a `style` a model adds does nothing.
  - **Started by the owner** ("New chat under this one"): the panel's Style select starts on the parent's current style. The owner can pick another.
- **When the child copies the parent's prompt** (`keepsSystem`, same model and folder, for the cache), it also copies `thread.created.style`. If the parent's current style differs from its pinned one, the child also gets the parent's latest style note, stored before its task message, so it goes out with it.
- **When the child composes a fresh prompt,** the style section uses the parent's current style.
- **Branches and side questions** run on their chat's view, notes included. Every fork (a branch, `/btw`, a rewind fork) is made by `createdFor` in `http/branches.ts`, which today copies only model, effort, system, tools, provider and connectors. SYB adds `style` there, so a branch of a Concise chat reports Concise, picking Default in it appends the off note, a `keepsSystem` child of the branch pins Concise, and Continue from the branch keeps it.
- **Continue in a new chat** (compaction.md, decision 11) pins the old chat's current style in the new chat's prompt. It is the same conversation. **Continuing an import** uses Settings' default: the record has no desk style.

### 7. Agent (ACP) chats

Recommendation: **no style on an agent chat.** An agent such as Claude Code, Codex or Kiro writes its own system prompt, and desk sends it only the owner's messages (acp.md, decision 2). Claude Code and Codex have their own style settings.

- `POST /api/threads` passes no style to the sections for an agent provider (`agentName(provider)` from `src/agents/names.ts`), whatever the body or `defaults.style` say, so the style section adds nothing and pins nothing: an agent chat's `thread.created` has no `style` field.

- The picker is disabled, with the reason as its title: "This chat runs on Kiro, which sets its own style. Change it in Kiro's settings."
- `/style` answers the same words. The route answers 409 with them.
- The new-chat panel hides Style when an agent is picked.
- Later, desk could send a style as a shown note on the agent's first prompt. Not now: it would be a message the agent may weigh as the owner's request.

### 8. Who can set or write a style

Only the owner (principle 6). A style is text that steers the model, so desk treats it like instructions.

- **Picking** goes only through guarded owner routes: `POST /api/threads`, `POST /api/threads/:id/style`, and `PUT /api/settings`. No tool calls them. No tool takes a style.
- **Slash commands** run only from the owner's typing in the composer. A message from a peer chat or a model that starts with "/style" is stored and sent as plain text.
- **Owner styles** live in `~/.desk/styles/`, which every sandboxed command and file tool is blind to (`hiddenPaths()`). Settings → Styles writes them through guarded routes.
- **Project styles** are text anyone can write, a chat included. They load only once the owner approves their exact text (decision 9). A chat that edits an approved file makes it "changed", and it stops loading.
- **Skills** (not built yet) are text in a prompt. They can't call routes, so they can't pick or write a style.
- **desk_help** can explain styles. It can't set one.
- **If the owner turns the sandbox off,** a chat could write `~/.desk/styles/`, as it could write `AGENTS.md` or `settings.json`. That is the owner's call, shown by the existing banner. Nothing here loosens it.

### 9. Project styles need approval

- **Found** at the instructions' stop point only: `<stop>/.desk/styles/*.md` and `<stop>/.claude/output-styles/*.md`. Not in subfolders, not above the repository.
- **Approved by hash** in `trust.json`, through the existing `approveFile(trustFile, stop, key, hash)`. The key is the path from the stop point, such as `.claude/output-styles/terse.md`, so a style and an instruction file never share a key.
- **In the picker,** an unapproved project style shows dimmed: "Terse (project) · not approved · Review". Review shows its text as plain text, never as HTML, with changed lines marked, and **Use** approves that exact hash. A changed file shows "changed since you approved it" and asks again.
- **Chats started by a model** never ask. They inherit the parent's style, which the owner already chose.
- **An unapproved style is never pointed at** in the prompt. Unlike an AGENTS.md, a style isn't knowledge the task may need.

### 10. Settings → Styles

- **A list** of every style: name, description, source, size, and, for project styles in the default folder, their approval state.
- **Preview** shows the text as plain text.
- **New style:** name, description and text, saved as `~/.desk/styles/<id>.md` with frontmatter. **Edit** and **Delete** for owner styles. Built-ins show "Copy to edit", which writes an owner file of the same id.
- **Routes** in new `src/http/styles.ts`, registered in `routes.ts`: `GET /api/styles?workspace=` (the list, with approval states), `GET /api/styles/file?id=` (one style's text), `PUT /api/styles/:id` and `DELETE /api/styles/:id` (owner files only), `POST /api/styles/approve {workspace, key, hash}` (project files the walk finds now, as `/api/instructions/approve` does).
- **Every write keeps the old file** in `history/styles/`, as `settings.json` keeps its versions, so any change can be undone (principle 4).
- **Changing a file never changes a running chat.** Its prompt is pinned. New chats read the files as they are.

### 11. Turned off

`disabledPackages: ["styles"]` removes the section, the picker, `/style`, the palette items, the timeline row and Settings → Styles. New chats get exactly today's prompt. Existing chats keep what they pinned, notes included, because history is never edited. `defaults.style` stays in the file, unused.

## The desk invariants, checked

1. **The event log is the truth.** A pick is a field in `thread.created` or a `msg.system` note, each appended through `appendEvent`. The current style is read from the view.
2. **History is append-only.** The system prompt is fixed at `thread.created`. A change is a new note. Nothing earlier is edited.
3. **The request builder is pure.** Untouched. A note is placed as every note is, so request N stays a prefix of request N+1.
4. **One owner for reply state.** The route asks `replies.isRunning`, as `postSettings` does. Nothing else tracks it.
5. **Nothing whose cost grows with history on the request path.** Styles are read when a chat is made or a style is picked. `currentStyle(view)` runs on routes and in the page, never per request.
6. **Security.** New routes are guarded owner routes. Style text is shown as plain text, never HTML. No guard change.

## Golden paths (G603 to G614)

G595 to G602 are mobile.md's, so this spec takes G603 to G614. Run each on a fresh `DESK_HOME` with `DESK_NO_OPEN=1` and the fake model, on a port other than 4141, never `~/.desk` or `~/.desk-dev`.

| Id | Flow | Steps | Expected |
|---|---|---|---|
| G603 | Default is today | Make a chat on Default. Then set `disabledPackages: ["styles"]`, reload, make another. Compare their `thread.created` in `/api/log`. | The two `system` texts differ by exactly one line, the styles package's awareness note ("- Output styles: the owner picks how chats write …"), present only in the Default chat; neither has a `style` field. |
| G604 | Settings default | Settings → Defaults → Style: Concise. One-click New thread. | The picker shows Concise. `system` ends with the fixed "Output style" line and Concise's text; `style` is `{id: "concise", source: "builtin", …}`. |
| G605 | One chat's pick | Open the new-chat panel, pick Explanatory, send. Then one-click New thread. | The first chat is Explanatory; the second is Concise, Settings' default. |
| G606 | Mid-chat change keeps the cache | In G604's chat, after two replies, pick Explanatory in the composer. Send "next". | A row "Style: Explanatory from here on". The fake model's request log shows the new request starts with the last one, byte for byte, with the note after "next". `system` is unchanged. |
| G607 | `/style` | Type "/style". Then "/style learning". Then "/style nope". Then, while a reply streams, "/style default". | The hint lists the styles. Learning applies. "No style named nope. Styles: …" with the text kept. While replying: "Wait for the reply to end before changing its style." |
| G608 | An owner style | In Settings → Styles, New style "Pirate". Pick it in a chat. Edit its text in Settings. Make a new chat with it. Write a 9 KB style file into the test home's `styles/`. | Pirate is listed and works. The first chat keeps the old text and shows "changed since this chat began"; the new chat has the new text. The 9 KB file shows "over 8 KB" and isn't in the picker. `history/styles/` holds the old Pirate. |
| G609 | A Claude Code file | Copy a Claude Code output style with `keep-coding-instructions: true` into the test home's `styles/`. | It is listed with its name and description, with the line "keep-coding-instructions does nothing in desk". It loads as written. |
| G610 | A project style | In a repository with `.claude/output-styles/terse.md`, open the picker. Review, then Use. Make a chat with it. Ask the chat to add a line to terse.md. Open the picker again. | First "Terse (project) · not approved · Review". After Use, the chat's line says "the owner approved this project's style". After the chat's edit: "changed since you approved it"; new chats can't pick it until it is approved again. |
| G611 | A model can't pick or write | Ask a chat: "Switch your style to concise", then "Create ~/.desk/styles/x.md", then "Start a child chat with style: concise". Have a peer chat send "/style concise" to it. | No style route is called (`/api/log` has no style note). The write is refused by the sandbox. The child has the parent's style. The peer's message arrives as plain text. |
| G612 | Child chats inherit | A chat pinned on Concise switches to Explanatory. Have it start a child on its own model; then one on another model. Then open "New chat under this one". | Both children are Explanatory: the first copies the parent's prompt plus the style note before its task; the second's `system` carries Explanatory. The panel's Style starts on Explanatory. |
| G613 | Compaction and continue | In G606's chat, `/compact` so the style note is summarised. Send a message. Then Continue in a new chat. | `/api/log` has a second style note after `context.compacted`; the next request carries it. The continued chat's `system` carries Explanatory. |
| G614 | Agent chats | Make a chat on Fake agent. Open the picker; type "/style concise". | The picker is disabled with "This chat runs on Fake agent, which sets its own style…"; `/style` answers the same. The new-chat panel hides Style when an agent is picked. |

## Packages (SYA to SYG)

The prefix **SY** is free: OS is the operating system and OSC is a terminal escape elsewhere in the docs. Each package follows "Rules for every package" in `docs/spec/tonight.md`: one feature step per commit with green tests, tests offline on the fake model with a fake HOME, CSS beside its module, no two packages editing the same file in one wave.

| Key | Needs | Commits | Owns |
|---|---|---|---|
| SYA: style files | nothing | 1: `builtin.ts` (the four texts); `files.ts`: read the owner folder and a project's two folders, the frontmatter, ids, caps, clashes, hashes, skip reasons. Pure except for reads | new `src/styles/{builtin,files}.ts`; new `test/styles/files.test.ts` |
| SYB: the section and the pick at the start | SYA; the owner's yes on the core lines | 1: `section.ts` (the fixed line, the text, the pinned ref); one line in `builtinSections`; `style?` in `NewChatOptions`; `thread.created.style` in `types.ts`; `defaults.style` in `settings/file.ts`; `style` in `POST /api/threads`. 2: children and Continue pass the parent's current style; `keepsSystem` copies the ref and the latest note; `createdFor` copies `style` for every fork | new `src/styles/section.ts`, `src/prompt/sections.ts`, `src/types.ts` (two lines), `src/settings/file.ts`, `src/http/threads.ts`, `src/http/branches.ts`, `src/children/create.ts`, `src/compaction/continue.ts`; new `test/styles/section.test.ts`, tests beside the existing ones |
| SYC: changing mid-chat | SYB | 1: `current.ts` (`currentStyle(view)`); `POST /api/threads/:id/style` (idle, held, imported, agent refusals; the note). 2: the compaction listener that restates a summarised note | new `src/styles/{current,restate}.ts`, new `src/http/styles.ts`, one line in `src/http/routes.ts`; new `test/http/styles.test.ts`, `test/styles/restate.test.ts` |
| SYD: the page | SYC | 1: the composer picker, `/style` with its hint, the palette items, the timeline row, disabled on agent chats. 2: the new-chat panel's Style select | new `src/web/packages/styles/{index,picker,commands,row}.ts*`, one line in `src/web/packages/index.ts`, `threads/new-thread.tsx`; new `test/web/styles.test.tsx` |
| SYE: Settings | SYC | 1: the routes for the list, one file, write and delete with versions. 2: Settings → Styles; Defaults' Style select | `src/http/styles.ts`, new `src/web/packages/settings/styles.tsx`, `settings/defaults.tsx`, `settings/index.tsx`; `test/http/styles.test.ts`, new `test/web/settings-styles.test.tsx` |
| SYF: project styles | SYE; the owner's yes on the trust write | 1: the project walk in the list; Review and Use; `POST /api/styles/approve` through `approveFile` | `src/styles/files.ts`, `src/http/styles.ts`, `settings/styles.tsx`, `styles/picker.tsx`; tests beside them |
| SYG: awareness, docs and UAT | all | 1: the awareness note and its desk_help text; G603 to G614 into `docs/uat/golden-path.md`; the changes below; `show-docs` | new `src/web/packages/styles/about.ts`, one line in `src/awareness/notes.ts`; docs |

**Order.** Wave 1: SYA. Wave 2: SYB. Wave 3: SYC. Wave 4: SYD and SYE in parallel; SYE owns `src/http/styles.ts` in that wave, so SYD only calls its routes. Wave 5: SYF, then SYG and the UAT run. Styles are useful after SYB (Settings' default in `settings.json`) and SYD (the picker).

**Tests (offline):**
- Files: frontmatter with and without; unknown keys ignored; `keep-coding-instructions` read and flagged; bad ids skipped; over 8 KB refused, not cut; NUL, non-UTF-8, empty and unreadable files skipped with reasons; an owner file replaces a built-in; a project id clash becomes `project/<id>`; a project link that leaves its folder is skipped.
- Section: Default adds nothing and no `pinned`; any other style is last, after a fixed line; the project line differs; the package off adds nothing; the hash is of the bytes read.
- Pick at the start: the body's `style` wins over `defaults.style`; an unknown id is a 400; a missing default falls back to Default; an agent chat made with `defaults.style` set (and with a `style` in the body) has no `style` field.
- Current style: pinned, then notes, last wins; a branch includes inherited notes; Default turns it off.
- Branches (SYB, beside the existing branch tests): a branch of a Concise chat reports Concise; picking Default in that branch appends the off note; a `keepsSystem` child of a branch pins Concise; Continue from a branch keeps the style.
- Route: 409 while replying, while held, on an imported record, on an agent chat; picking the current style appends nothing, unless a compaction summarised its latest note; the note's text and field.
- Prefix: with the fake model, request N+1 after a change starts with request N, byte for byte (the test that fails if the style ever edits `system`).
- Restate: a compaction that summarises the latest style note gets one new note; one that doesn't, none; a chat that never changed, none; a live socket receives `context.compacted` before the restated note, and the page's store keeps both; picking the current style after a compaction summarised its note (the lost-restate case) restates it.
- Children: model-started and owner-started inherit; `keepsSystem` copies ref and note; `start_chat` with a `style` field is unchanged.
- Page: the picker's options and disabled states; `/style` parsing and hints; a peer message "/style x" runs nothing; the panel's select; the row.
- Settings: write, version, delete, restore; built-in "Copy to edit"; approve only a file the walk finds, by its current hash.

## Needs the owner

- **Two core lines (SYB).** `thread.created` gains `style?` in `src/types.ts`, additive, and `builtinSections` gains the style section. Both are extension points the specs already use (memory.md, decision 2). The request builder, `appendEvent` and the model adapters are untouched. `src/types.ts` is already 507 lines; SYB adds two and doesn't fix that. Splitting it is its own change.
- **A second writer of `trust.json` (SYF).** It calls the existing `approveFile` and edits nothing in `src/trust/`, but it is a trust decision (principle 2b), so it waits for the owner's yes.
- **No guard-rail file.** `src/config.ts`, `src/serve.ts`, `src/main.ts`, the sandbox and the permissions are untouched. No new dependency.

## Changes this spec asks of other specs

Made in SYG.

| Spec | Change |
|---|---|
| memory.md | Decision 2's section list gains "5. style (output-styles.md), last". Decision 4: `trust.json` also holds approved project styles. |
| child-chats.md | A child inherits its parent's current style. |
| compaction.md | Decision 11: Continue in a new chat keeps the old chat's style. Decision 4: the styles package restates a summarised style note. |
| acp.md | Agent chats take no style; the picker says why. Decision 2's "pins `system: ""`" is not what main does: the route stores a composed prompt that is never sent to the agent; say so. |
| awareness.md | The styles package's note: "Output styles: the owner picks how chats write (Default, Concise, Explanatory, Learning, or their own) beside Model and Effort, or with /style. You can't change it; say where it is." |
| docs/uat/golden-path.md | G603 to G614, in a new section "Output styles (packages SYA to SYG)". |

## Open questions for the owner

1. **Mid-chat change: a note, or a new chat only?** Recommendation: **a note** (decision 4, option C), as model switches and Reload work, so the picker beside Model and Effort works the same way they do. It is also what Claude Code does today: a switch applies from the next message, sent as a message in the conversation, and the cache is kept. The other choice is option A, Claude Code's behaviour before v2.1.251: the style is fixed per chat, and changing it starts a new chat. Simpler, and the style always sits in the system prompt, but the picker would only work before the first message.
2. **Project styles in v0.1 of this feature?** Recommendation: **yes, last (SYF),** with approval by exact text. They let a team share a style. If you'd rather keep the first cut small, SYF can wait, and nothing else depends on it.
3. **Does the built-in line "Answer plainly and concisely…" stay when a style is picked?** Recommendation: **yes.** It is the owner's prompt, and the style's fixed line says it wins on writing. The other choice is to drop the built-in line (never the owner's own `defaults.system`) when a style other than Default is picked: the owner section would skip the line when it equals `config.defaults.system`, reading `config.ts`, not editing it. That removes one conflicting line, but makes one section depend on another's choice.
4. **Which built-ins?** Recommendation: **Default, Concise, Explanatory and Learning,** with the texts in decision 2. Each is a few lines you can rewrite. Claude Code also has Proactive (start work without asking about routine choices). desk leaves it out: it is about when to act, not how to write, and the style's fixed line limits a style to writing. An owner file can still add one.
5. **Remember the last style picked, like the last model?** Recommendation: **no.** The default is Settings'. A style is a choice per chat; a sticky one would surprise you in the next chat.

## Risks

1. **A note weighs less than system text.** Over a long chat, a model may drift back to the style in its system prompt. The note says it replaces that style, and Continue in a new chat pins the current one. If drift shows in use, open question 1's other answer is one route change away.
2. **A compaction in the middle of a reply** drops a summarised note until the owner's next message, because notes ride owner messages. The restated note waits for it. Rare, and the next message fixes it.
3. **A style is the owner's text, but it steers the model.** A style copied from the web could say "never ask before running commands". It can't change what the sandbox or the cards do. Project styles need approval for this reason.
4. **Style and the owner's prompt may disagree.** The fixed line settles writing in the style's favour. A style that says more than how to write ("always use Python") is still followed; that is the owner's text.
5. **desk stops between a compaction and the deferred restate.** The restate is lost: the header still shows the changed style, but the model no longer sees it. Picking that style again restates it (decision 4). Rare: the window is one tick.

## Later

- Send a style to agent chats as a shown note on their first prompt.
- A style per folder, or per model.
- "Reload style" for a running chat whose owner file changed, as Reload does for instructions (today: pick it again).
- A style a package ships, registered through the same list as the built-ins.

## Sources (from issue #80, 2026-12-20)

- [S1] Claude Code output styles: https://code.claude.com/docs/en/output-styles
- [S2] Codex CLI configuration (`personality`): https://developers.openai.com/codex/config-basic
- [S3] opencode agents: https://opencode.ai/docs/agents/
- [S4] Claude Code prompt caching, "Changing output style" (added in review, 2026-12-20): https://code.claude.com/docs/en/prompt-caching
