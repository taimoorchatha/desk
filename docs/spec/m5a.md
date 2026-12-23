# M5a spec: skills and agents

Goal: desk can do three new things, each building on the one before it.
1. **Skills.** Your Agent Skills folders work in desk unchanged. The model sees a short list of them, and loads one only when a task needs it.
2. **Agents.** The model can hand a task to a child thread that has its own system prompt, tools, model and effort. The child works, then reports back. Children show under their parent, run side by side, and stop when the parent stops. Profiles come from `.claude/agents/*.md` files in Claude Code's format.
3. **Ultracode.** With a per-thread toggle on, the model can write a workflow script that runs many agents: fan-out, pipelines, adversarial checks, fix loops. desk runs the script in the OS sandbox and shows a progress tree. Token budgets cap the run and everything under the thread, and a stopped or cut run can be resumed. Ultracode is an optional package, not core.

The owner asked for this ahead of the plan ("a P1 would be nice to support ultracode mode... we will also need to support agents and skills"). It pulls the skills catalogue forward from M5, and sub-agents, profiles and spending caps forward from M6. The rest of M5 (AGENTS.md, compaction, MCP, which `docs/spec/connectors.md` builds, and so on) and M6 (forks, triggers, inbox) keep their places. PLAN section 7 lists "workflow engines" as something desk won't build in v1; ultracode needs the owner to amend that line (open question 3).

Read first: `docs/principles.md`, `CLAUDE.md`, `docs/spec/m2.md` (the conversation rules), `docs/spec/m3.md` (the sandbox, permissions, checkpoints and redaction), `docs/spec/release-v0.1.md` (packages Z and Y), `docs/spec/ui-packages.md`, `src/types.ts`, `src/loop/request.ts`, `src/loop/reply.ts`, `src/tools/registry.ts`.

**Starts only after M3 is merged and G1 to G28 pass, and after release packages Z and Y (G29 to G32).** M5a depends on M3's `sandboxedSpawn`, `decide` and approval card, and on Y's model and effort pickers in Z's per-pane composer. The owner noticed the pickers are missing from the composer, so Y comes first, as wave 0.

Package letters start at **BA**, and golden paths at **G33**, because release v0.1 already uses Z, AA and G29 to G32.

## Sources

Every format and API rule below comes from one of these, read on 2026-12-15:
- **Agent Skills format:** agentskills.io/specification (`name` and `description` required, three loading levels, `scripts/`, `references/`, `assets/`).
- **Claude Code skills:** code.claude.com/docs/en/skills (locations, precedence, every frontmatter field, `${CLAUDE_SKILL_DIR}`, `` !`command` `` injection, the 1,536-character listing cap, the reserved `synced` folder).
- **Claude Code subagents:** code.claude.com/docs/en/sub-agents (file format, precedence, every frontmatter field, nesting depth, permission prompts, resume; `skills` preloads at most 32 and never a `disable-model-invocation` skill).
- **Claude Code workflows and ultracode:** code.claude.com/docs/en/workflows (the script API `agent`, `parallel`, `pipeline`, `phase`, `log`, `args`, `meta`; `Date.now()`, `Math.random()` and a no-argument `new Date()` throw; a script containing `import()` fails before it runs; 16 agents at once, 4,096 items per call, 1,000 `agent()` calls; resume rules; a schema is checked before the agent starts and output is retried up to 5 times; `claude --effort ultracode` sets `xhigh` but `/effort ultracode` keeps the current effort; with ultracode on, the approval is skipped only in auto permission mode).
- **Claude API** (platform.claude.com, docs pages named here):
  - "Change tools or instructions without failing the prefix check": keep `system` and `tools` fixed; put updates at the end; **text that other people can edit goes only in a `tool_result` block**, never in `system`, a system message or user text; "a file that your user expects Claude to follow can go in a user message"; when removing a secret, "remove it from every message and summary that repeats it, too".
  - "Mid-conversation system messages and tool changes": `tool_addition` and `tool_removal` blocks; `tool_reference` must name a tool in `tools` (else 400 `tool_reference_unresolved`); `defer_loading: true`, with at least one tool not deferred; the placement rule (right after a user turn, tool results included, and before an assistant turn); consecutive system messages are judged together; on Sonnet 5.5 and Haiku 5.5 a system message right after tool results may be ignored as untrusted; not available on Sonnet 5; beta headers `inline-tools-2026-09-15` (preferred where both work) and `mid-conversation-tool-changes-2026-07-01`; "not a place for untrusted content".
  - "Preserved thinking": on a model without mid-conversation system messages, leave them out of its requests only and keep them in stored history.
  - "Prefix checks on thinking blocks": a deferred tool nothing has referred to isn't part of the check; `model`, `effort` and `cache_control` aren't either; `prefix_mismatch_behavior: "error"` needs beta `thinking-binding-controls-2026-08-01` and goes in `thinking.block_binding`.
  - "Per-message effort": `role: "system"` with `output_config.effort`, beta `mid-conversation-output-config-2026-07-01` (used by Y).
  - "Prompt caching": prefix order `tools`, `system`, `messages`; cache reads cost 0.1 times base input (0.05 on Opus 5.5 and Sonnet 5.5, 0.025 on Fable and Mythos 5.1 and 5.2); 5-minute writes 1.25 times, 1-hour writes 2 times; a longer TTL must come before a shorter one; an entry is usable only after the first response starts; empty text blocks can't be cached.
  - "Structured outputs", JSON Schema limitations (shared by strict tool use): every object needs `additionalProperties: false`; no recursive schemas, `oneOf`, `not`, numeric or string-length constraints; at most 20 strict tools, 24 optional parameters and 16 union-typed parameters per request; otherwise a 400.
  - "Build an orchestration mode": standing consent in the tool's description, mode notes as system messages, a hard cap on all subagents in a session.
- **desk's own research:** a Worker is not a security boundary (PLAN 4.11, research/08).

## The three ideas side by side

| | Skill | Agent | Workflow (ultracode) |
|---|---|---|---|
| What it is | instructions in a folder | a child thread | a script that runs many children |
| Who decides what runs next | the model, turn by turn | the child's model | the script |
| Where results live | the thread's context | the child's thread; only its report reaches the parent | script variables; only the final value reaches the parent |
| Package | `skills` | `agents` | `ultracode` (optional) |
| Turned off | the `skill` tool and the catalogue go away | the `agent` tool goes away | the toggle and `run_workflow` go away |

## Whose text is it? (trust)

Skills and profiles are files, and files can be written by anyone who touched the repository. The Claude API docs are explicit: text that other people can edit must reach the model only inside a `tool_result` block. desk sorts every file into one of three sources:

| Source | Where | Trusted? | Where its text may go |
|---|---|---|---|
| `desk` | skills shipped inside a desk package | yes | tool descriptions, system prompts, a child's first message |
| `home` | `~/.claude/skills/`, `~/.claude/agents/` | yes: you put them there | the same |
| `workspace` | `<workspace>/.claude/skills/`, `<workspace>/.agents/skills/`, `<workspace>/.claude/agents/` | only if you trust the workspace | untrusted: tool results only; trusted: like `home` |

- **Trusting a workspace** is your decision, made in Settings → Skills ("Trust this workspace", `PUT /api/skills/trust`, #120) and stored in `~/.desk/trust.json`, a protected file. No tool can write it (M3 rule 3). An entry matches one exact real path, never its subfolders, so trusting `~/code` doesn't trust a repo the model clones into it. A thread pins `trusted` at `thread.created`, so changing trust affects new threads only.
- **Untrusted is the default.** In an untrusted workspace:
  - no workspace skill or profile name reaches a tool description. The description says only "N workspace skills and M workspace profiles; call skill {list: true}"; names and descriptions come back as tool results;
  - the model reads workspace skills only through the `skill` tool, can't use workspace profiles, and can't fork or preload a workspace skill into a child. It is told why, and that you can trust the workspace in Settings.
- **When you type `/name`,** you are asking for the skill, so its body goes into your message as user text, whatever its source. The API docs allow this. Nothing else puts untrusted text into a user message: not a fork, a preload or a child's task.
- **A trusted workspace can't grow its own trust without you.** A new or changed skill or profile stays inactive until you approve it. Approval pins its hash in the protected `~/.desk/trust.json`: Settings → Skills shows each skill's text and the files beside it, and "Approve this text" approves exactly that hash (#120). **Amended by the owner in #120 (2026-12-23):** chats can't write a trusted folder's `.claude/skills`, `.agents/skills` or `.claude/agents` at all (write_file, edit_file, sandboxed commands, agents), because the scripts beside an approved SKILL.md aren't hashed; this replaces decision 2's "desk may write its own skills" for trusted folders. An untrusted folder's stay writable. On macOS a command also can't create or rename `.claude` or `.agents` in a trusted folder; on Linux bwrap protects only folders that exist, so a command can create a missing skill folder there, which the file tools refuse and which still needs approval. A part that links out of the folder is protected only as the link, a skill linked in from elsewhere in the folder is never approved, each chat's sandbox holds only the trusted folders inside its own, and a `trust.json` the strict reader refuses still protects what it lists as trusted (one that isn't JSON protects every chat's own skill and agent folders). Otherwise an injected model could write a profile that becomes a trusted system prompt. A write caused by another chat says which chat it came from (docs/spec/chats.md). A workspace profile whose hash changed since the thread pinned it is refused when a child starts: "this profile changed since the thread started; start a new thread".
- **Workspace skills can't shadow desk skills** that desk's own text names (today only `workflow-authoring`). A `home` skill can, because you wrote it.
- **Home is trusted as a whole.** A third-party skill you installed into `~/.claude/skills` counts as yours. Settings says so beside the list.
- **The same trust decision will cover M5's AGENTS.md and CLAUDE.md loading.** Build it once, here.

## Skills

### Where desk looks, and which wins

- **Home:** `~/.claude/skills/<folder>/SKILL.md`.
- **Workspace:** `<workspace>/.claude/skills/<folder>/SKILL.md` and `<workspace>/.agents/skills/<folder>/SKILL.md`. Only the workspace root, not parent or nested folders. A folder whose real path leaves the workspace's real path (a symlink out) is skipped.
- **Packages:** `src/<package>/skills/<folder>/SKILL.md`, for desk's own skills (source `desk`).
- **Skipped:** a folder named `synced` (Claude Code's store of claude.ai account skills; desk doesn't read another tool's managed store), names starting `anthropic-skills`, folders without `SKILL.md`, a `SKILL.md` over 256 KB.
- **Name clashes:** `home` wins over `workspace`, as in Claude Code. Inside a workspace, `.claude/skills` wins over `.agents/skills` (desk's choice; Claude Code's docs don't say). `desk` skills lose to both, except the reserved names above. The loser is listed in Settings as "shadowed".
- **Caps:** at most 200 skills per thread; the rest are skipped and listed with the reason.

### Frontmatter

desk reads the YAML frontmatter with a small parser of its own (about 70 lines), because a YAML dependency needs the owner's approval and Bun's built-in YAML would put a Bun API outside the three allowed modules. It handles `key: value` with plain, single- or double-quoted values, `[a, b]` lists, `- item` lists, and `|` or `>` block text. Anything else (nested maps such as `metadata`) is skipped. As in Claude Code, if the frontmatter doesn't parse, the skill loads with no fields: its name is the folder name and its description is the first non-empty body line.

| Field | What desk does |
|---|---|
| `name` | The skill's name; the folder name if absent. 1 to 64 characters of letters, digits, `.`, `_`, `-` and single inner spaces (Claude Code allows spaces), not starting with `-`; otherwise skipped with a reason. |
| `description`, `when_to_use` | Joined and cut at 1,536 characters, as Claude Code does. Control characters, `<` and `>` are removed before listing. |
| `disable-model-invocation: true` | Left out of the model's list and of `list: true`; the `skill` tool refuses it by name; it can't be preloaded or forked. You can still type `/name`. |
| `user-invocable: false` | Left out of the `/` menu. |
| `argument-hint`, `arguments` | Shown in the `/` menu; `$ARGUMENTS`, `$0`, `$1` and named arguments are filled from what you type after `/name`, or from the tool's `args`. |
| `context: fork`, `agent` | The skill runs as a child thread with that profile, if its source is trusted and the host seam allows a child here (see Agents). Otherwise, or without the `agents` package, it loads inline as a tool result, with a note saying why. |
| `allowed-tools`, `disallowed-tools` | **Ignored.** A file can't grant or change permissions. Shown in Settings so you know. |
| `model`, `effort` | Ignored inline. With `context: fork`, used for the child. |
| `hooks`, `paths`, `shell` | Ignored in M5a: desk has no hooks and no nested loading. |
| `license`, `compatibility`, `metadata` | Accepted and not acted on. |

### Pinning: the catalogue is fixed at `thread.created`

- At thread creation, the skills setup step scans the folders and pins `skills: SkillRef[]` in `thread.created`: name, description, source, real path of the folder, SHA-256 of `SKILL.md`, and whether the model may invoke it.
- **The `skill` tool's description is built from that list once,** at creation, and pinned with the rest of `tools`. It lists `desk` and `home` skills (and a trusted workspace's) with their descriptions; untrusted workspace skills appear only as a count. Overflow past 20,000 characters is listed by name only.
- **A skill added later** doesn't appear in a running thread. Start a new thread. This keeps `tools` byte-identical, which the cache and the prefix check need. (Claude Code picks up new skills live; desk deliberately doesn't.)
- **A skill changed later** still loads: the tool reads the file as it is now, and the result says "this skill changed since the thread started" when the hash differs. Whatever was read is stored in `tool.ended`, so the request builder never touches the file.

### Progressive disclosure: the `skill` tool

```ts
skill { name: string, file?: string, args?: string }   // load a skill, or one of its files
skill { list: true }                                   // names, sources and descriptions of every model-invocable pinned skill
```

1. **Level 1, the list:** trusted names and descriptions in the tool description; `list: true` returns all of them as a tool result.
2. **Level 2, the body:** `skill {name}` returns a header line ("Skill greet, from the workspace, at /path"), the body with the frontmatter removed and substitutions applied, then the skill's files (up to 100 relative paths).
3. **Level 3, the files:** `skill {name, file}` returns one file. It must be a regular text file under 256 KB, and its real path must stay inside the skill folder's real path (no `..`, no symlink out).

- **Substitutions:** `${CLAUDE_SKILL_DIR}` becomes the folder's real path, `${CLAUDE_PROJECT_DIR}` the workspace, `${CLAUDE_SESSION_ID}` the thread id, `${CLAUDE_EFFORT}` the thread's current effort, and the `$ARGUMENTS` forms the args. Values aren't expanded again.
- **Bundled scripts:** the model runs them with `run_command`, sandboxed as always. A `home` skill folder is outside what the sandbox can read, so each pinned `home` skill folder is added to that thread's `readable` list (read-only), **only if its real path is inside the real path of `~/.claude/skills`**. Inside each such folder, `.env*` files and `.git/` are added to the thread's `hidden` list, so a token kept beside a skill's scripts stays out of reach. A skill symlinked in from elsewhere still loads as text, but its scripts can't run. This needs M3's `defaultPolicy` to take a per-thread `readable` and `hidden` list.
- The tool is `parallel: true`, `kind: "read"`, and allowed by default: `{ tool: "skill", effect: "allow" }` in BUILTIN_RULES (owner, 2026-12-23, #120), in every mode. The owner's switch, Settings → Guard rails → "Skills run without asking" (`skills.runWithoutAsking` in `permissions.json`, on by default), turns it into an ask like any tool without a row, under YOLO too; off is a tightening, and the owner's own rules on the skill tool decide it either way.

### Typing `/name`

- The composer shows a `/` menu of the thread's pinned skills with `user-invocable` not false.
- **The messages route expands it when an owner's message arrives:** `msg.user` stores your text exactly as typed, plus `skills: [{name, source, hash, text}]` with the substituted body. The request builder sends each as a text block after your text. The file was read once, at receipt, so the builder stays pure. A child's `from: "parent"` message is never expanded.
- An unknown `/word` is sent as ordinary text.

### What a skill can and can't make desk do

A skill is text from a file, possibly written by a stranger. It can:
- put instructions in front of the model, through a tool result (or your message, when you invoke it);
- point the model at files in its own folder;
- suggest commands, which the model may then run through `run_command`, under the sandbox and your permission rules like any other command;
- if its source is trusted, with `context: fork`, choose a profile for a child, which then gets everything a child gets and nothing more.

It can't:
- **run anything when it loads.** `` !`command` `` lines are shown to the model as plain text, never executed. That one Claude Code feature is deliberately not supported, because it would run workspace-chosen commands with no model turn and no permission check in between;
- grant permissions, add or remove tools, or change the thread's model, effort or system prompt;
- create a child past the host seam's limits (depth, kind, counts, budgets);
- read outside its own folder through the `skill` tool, or reach any hidden or protected path;
- reach the model's system prompt, tool descriptions or a child's messages when its workspace is untrusted;
- register hooks, MCP servers or anything else that runs code. An MCP server is added only by the owner, in Settings, Connectors (`docs/spec/connectors.md`, decision 3).

**The honest limit:** a hostile skill can still talk the model into asking for something harmful, exactly as a hostile README can. What stops the harm is the sandbox, the protected paths, the budgets and your approvals, not the text.

## Agents

**Changed 2026-12-20: child chats (`docs/spec/child-chats.md`) are built and replace BC, and parts of BE and BF.** The model starts a child with `start_chat` and reads it with `read_chat`; the host seam below is the children seam (`src/children/`, `create` with `by`), the lineage is `src/store/lineage.ts`, and permissions, resume, budgets and Stop come from child chats' decisions 5, 7 and 9. This section stays as the design for **profiles** (`.claude/agents`, BE), which become `start_chat {profile}` later (child-chats.md "Later"). Where it differs from child-chats.md, child-chats.md wins.

### Profiles

A profile is a Markdown file with YAML frontmatter; the body is the child's system prompt (Claude Code's subagent format).

- **Where:** `<workspace>/.claude/agents/**/*.md` and `~/.claude/agents/**/*.md`, scanned recursively as Claude Code does. Only the workspace root's `.claude/agents`; Claude Code also scans each parent folder up to the repository root, and desk doesn't. The name comes from the `name` field, not the path.
- **Which wins:** Claude Code puts the project above the user. desk does the same in a trusted workspace. In an untrusted workspace, workspace profiles can't be used, so the `home` one wins.
- **Built-in profiles** (source `desk`): `general`, with desk's agent prompt and the parent's tools (see the tool rules below); and `explore`, with only `read_file`, `list_files`, `search` and `skill`.
- **Pinned like skills:** `profiles: ProfileRef[]` in `thread.created` (name, description, source, path, hash), listed in the `agent` tool's description with the same trust rule (untrusted ones only as a count). At most 200. The file is read again when a child starts (refused if a workspace profile's hash changed), and the child's own `thread.created` stores the result in full.

| Field | What desk does |
|---|---|
| `name`, `description` | Required; otherwise skipped with a reason. `name` follows the skill-name rule above (stricter than Claude Code's 256 characters, so no newline or long text reaches a description). |
| `tools` | A list or a comma-separated string (`Read, Grep, Bash`). Mapped to desk's tools: `Read`→`read_file`, `Write`→`write_file`, `Edit` and `MultiEdit`→`edit_file`, `Glob`→`list_files`, `Grep`→`search`, `Bash`→`run_command`, `Agent` and `Task`→`agent`, `Skill`→`skill`. Unknown names and entries with a pattern, such as `Bash(git *)`, are left out with a note: leaving out is the safe direction. Absent means the parent's tools, subject to the tool rules below. |
| `disallowedTools` | Removed after mapping. |
| `model` | `inherit` or absent means the parent's current model. `opus`, `sonnet`, `haiku` and `fable` mean the newest model of that family in `listModels()`. A full id must be in `listModels()`, otherwise the parent's model is used, with a note. The provider is always the parent's. |
| `effort` | Used if valid; otherwise the parent's current effort. |
| `maxTurns` | The child's step cap (at most 100). |
| `skills` | Each named skill's body is added to the child's first message, as `/name` would be. At most 32. Only trusted skills that the model may invoke; any other is skipped, with the reason in the child's header. |
| `permissionMode` | Only narrowing modes apply: `plan` keeps only read-only tools; `dontAsk` turns every ask into a deny. `acceptEdits`, `auto` and `bypassPermissions` would widen, so they're ignored with a note. |
| `omitClaudeMd` | Honoured once M5's AGENTS.md package exists. |
| `mcpServers`, `hooks`, `memory`, `isolation`, `background`, `initialPrompt`, `autoCompactWindow`, `experimental` | Ignored in M5a, listed in the child's header. |
| `color` | One of a fixed palette (red, orange, yellow, green, cyan, blue, purple, pink); anything else gets the default. Never passed through as CSS. |

**A child's tools, in one rule.** Start from the profile's tools (or the parent's), keep only those the parent has pinned, then:
- `agent` stays only if the profile lists `Agent` (or `general` is used) and the child is at depth 1;
- `run_workflow` is always removed, whatever the kind or profile;
- the peer tools (`list_chats`, `send_to_chat`, `ask_chat`, `read_message`) are always removed: only root chats talk to each other (see "Chats talking to chats");
- a workflow child with a `schema` gets one extra tool, `submit_result` (the one exception to "a subset of the parent's").

Its permission rules always include all of its ancestors'.

### The host seam: one door for every child

Every child is created through `ctx.threads.createChild`, whoever asks: the `agent` tool, a `context: fork` skill, or the workflow runner. The seam, not each tool, refuses with a readable reason when:
- the child would be deeper than 2, counted from the lineage;
- the creator is a `workflow-agent` (no nesting inside workflows);
- the creating execution already made 20 children (agents and forks; workflow agents count against their run's caps instead);
- the root ceiling is reached (see Limits);
- the caller's signal has fired (a queued call never starts a child after Stop).

The seam also gives the child its id, derived from the call that made it: `agent-<callId>` for an agent or fork child, `wf-<callId>` for a workflow run. One call makes at most one child or run, so `onRestart` can name it from `tool.started` alone.

### The `agent` tool

```ts
agent {
  task: string;       // the whole brief: the child sees nothing else of this thread
  profile?: string;   // a pinned, usable profile; default "general"
  label?: string;     // a few words for the timeline, e.g. "read a.txt"
  model?: string;     // overrides the profile's, same rules
  effort?: Effort;
  resume?: string;    // a child thread id from an earlier report: send `task` to it and continue
}
```

1. **Create the child** through the seam. Its `thread.created` holds `parent: {thread, callId}`, `kind: "agent"`, the resolved system prompt, tools, model and effort, `profile`, `limits`, the parent's `workspace`, `trusted`, `readable` and `hidden`, and its own `skills` and `profiles` catalogues (copied from the parent, so they match). Then `msg.user {text: task, from: "parent"}`.
2. **Run it** through the ordinary reply loop: `replies.start(child)`.
3. **Wait** with `replies.settled(child)`. reply.ts answers this, as the one owner of reply state.
4. **Report.** The tool result is a status line ("Report from agent 'read a.txt' (explore, claude-haiku-5-5, 4 steps, 21k tokens, thread agent-…):"), then the text of the child's last reply. If the child stopped, failed or hit a budget, the status says so and the partial text follows. `runTool` caps it at 30,000 characters as usual. The child's thinking never reaches the parent: each thread is its own conversation.

- **Side by side.** The `agent` tool sets a new `ToolDef` field, `runsAlongside: true`, so neighbouring `agent` calls run in one batch. `parallel` keeps its M2 meaning, "changes nothing", which still decides checkpoints. At most 4 children run at once per batch; the rest wait their turn and check the signal before starting. Two children editing the same file are caught by the stale-file check in `write_file` and `edit_file`, because each child has its own `seen` map.
- **Your messages.** A child's composer is disabled ("This thread works for <parent>. Talk to the parent."), and the messages route returns 409 for any thread whose `kind` isn't `chat`. You can still stop it and answer its approvals. The parent's task shows in the child with a "from parent" tag.
- **Resume** (`agent {resume, task}`) appends `task` to that child as a new `msg.user {from: "parent"}` and runs it again. Only a child of this thread, only while it's idle, and only while it's under its budget (otherwise refused: start a new agent). A `model` or `effort` given with `resume` appends `thread.model_changed` or `thread.effort_changed` to the child; its `thread.created` never changes. If the root was rewound since the child last ran, the child first gets M3's rewind note.

### What a child inherits

| Thing | How |
|---|---|
| Workspace | The parent's real path, copied into the child's `thread.created`. |
| Sandbox | The same `defaultPolicy(workspace, threadTmp, network, readable, hidden)`, with the child's own temp folder. The parent's extra `readable` and `hidden` lists (home skills) are copied. Network is asked per call, as always. |
| Permission rules | `decide` reads, in order: built-ins, `~/.desk/permissions.json`, then each ancestor's `perm.rule` events from the root down, then the child's own. Last match wins, so the nearest rule wins. The read is one indexed query by thread ids, not a log scan. |
| Checkpoints | Children take none. The parent's step that calls `agent` is not `parallel`, so Q snapshots the workspace before it, and rewinding the parent to before that step undoes every child's changes. This also avoids several children locking one shadow repo at once. Rewind is offered on root threads only, and refused (409) while any descendant runs, workflow agents included. |
| Redaction | See "Redaction across threads" below. |
| Trust | The parent's pinned `trusted`. |
| Model and effort | From the profile or the call, else the parent's current values (after any `thread.model_changed` or `thread.effort_changed`). |

### Approvals from children reach you

- A child's ask is an ordinary `perm.asked` in the child's thread, answered through the existing route.
- **You see it in three places:** inline in the parent's agent card, or in the run's progress tree for a workflow agent ("agent 'fetch docs' asks: run `curl -sI https://example.com` with network"); in the child thread; and as a "needs you" dot on the root thread in the sidebar. Your M4 notifications fire for it like any other ask.
- **"Always" from a child writes the rule to the root thread,** so its siblings, later children and the root itself stop asking. In a child the button says what it really covers: "Always for <root title> and all its agents".
- A parent's Stop cancels its children's open asks (`perm.answered {decision: "cancelled"}`, through Q's existing path).

### Stop, restart and resume

- **Stop on the parent stops every descendant.** Stop aborts the parent's `ctx.signal`. The `agent` tool listens to that signal and calls `replies.stop(child)` for each child it started; a child's own `agent` calls do the same for theirs. Nothing new tracks running threads.
- **The `agent` tool returns as soon as it's aborted,** without waiting for `settled`: "Stopped. Agent 'read a.txt' (thread agent-…) was stopped; its work so far is in that thread." plus any partial text. Otherwise the parent's 3-second grace would usually win the race and leave the generic M2 message.
- **A desk restart** cuts every open execution, as in M2. Two changes:
  - `resume()` **does not start** a thread whose `thread.created` has a `parent`, because nobody is waiting for its report.
  - A `ToolDef` may give `onRestart(started): string`, the output for a call cut by a restart. It's a pure function of `tool.started`: the child id is `agent-<callId>` (or `input.resume`). The `agent` tool says: "desk restarted while agent 'read a.txt' (thread agent-…) was working. Its work so far is in that thread. To continue it, call agent with resume: "agent-…"." Without `onRestart`, the M2 message is kept.

### Limits and cost

- **Steps:** a child's `thread.created.limits.maxSteps` (default 50, the profile's `maxTurns`, at most 100). reply.ts reads it instead of the fixed 100.
- **Child budget:** `limits.budgetTokens` (default 500,000). After each step, reply.ts compares the thread's usage from the `thread_usage` projection; at or over the budget, the execution ends `done` with "budget reached". Each request's `max_tokens` is the smaller of the configured value and what's left of the budget (at least 1,024), so the overshoot stays small.
- **Root ceiling:** every child, grandchild and workflow agent created during one execution of a root thread draws from one pool, `DESK_ROOT_BUDGET` (default 4,000,000). The lineage projection stores each child's `rootExecution`, and an `execution_usage` row holds the running total, written in the same transaction as each `msg.assistant`. When the pool is spent, the seam refuses new children and every running descendant ends at its next step with "the task's budget is spent". A second `run_workflow` in the same execution draws from the same pool.
- **How tokens are counted:** input, output and cache writes count in full; cache reads count one tenth. That's what most models bill; Opus 5.5 and Sonnet 5.5 bill 0.05 and Fable and Mythos 0.025, so desk errs on the side of stopping early, with one rule for every model. A long, well-cached child then isn't stopped for reading its own history.
- **Not counted:** a stream that fails mid-response and is retried is billed but returns no usage. Disclosed in the usage line's tooltip.
- **The parent's cache while it waits.** desk caches with the default 5-minute TTL. A child or run that takes longer means the parent's next request writes its prefix again, at 1.25 times its input price. That's the parent's own usage, shown in its usage line, and not part of any child budget. Children started together don't share a cache in M5a (Claude Code holds siblings back so they do). Open question 5 covers a 1-hour TTL.
- **Rollup:** `thread_usage` is updated in the same transaction as each `msg.assistant`, and summed by root. A reply's usage line gains "· agents 230k" for the children it started.
- **Config:** `DESK_AGENT_BUDGET`, `DESK_WORKFLOW_BUDGET` and `DESK_ROOT_BUDGET` in `src/config.ts`, read only from the launching shell, like M3's settings. They're ceilings: the model may ask for less, never more.

### Redaction across threads

M3's T blanks one event at a time. M5a adds text in new places, and a secret can travel: from a child's tool output into its report, the parent's `tool.ended`, a workflow value and another agent's task.
- **New fields T must blank.** `msg.user.skills[].text` (it holds your `/name` arguments) blanks with `text`. Packages declare which fields of their own events carry text, through one list (`redactFields`), and T reads it: `workflow.started` (`args`, and the script reference becomes "[redacted]"; the blob is deleted when nothing else refers to it), `workflow.log` (`text`), `workflow.agent.ended` (`value`) and `workflow.ended` (`value`, `error`).
- **"Redact everywhere under this root."** From any redaction dialog, desk lists every event in the root's tree whose text fields contain the exact string, with its thread, and redacts them all in one confirm. Each thread gets its own `event.redacted`, so each builder drops its own later thinking.
- **Resume never brings it back:** a workflow key whose child thread or stored value was redacted runs again.

## Ultracode

### What it is

Ultracode mirrors Claude Code's dynamic workflows: the model writes a JavaScript script that orchestrates agents, desk runs it, and only the script's final value lands in the thread. The plan lives in code, so it can fan out to dozens of agents, apply a quality pattern (independent verifiers, a fix loop) and be resumed.

- **Off by default, per root thread.** A toggle beside the model and effort pickers. Turning it on is your opt-in to large runs.
- **Optional package.** It lives in `src/ultracode/` and `src/web/packages/ultracode.tsx`, registered through the tool list, the thread-setup list and the web package list. Removing those three lines leaves desk working, and a test proves it.

### The core seams it needs

Ultracode adds nothing private to core. It uses six seams, and all but the last exist for other packages too:

1. **Child threads** (package BC): `thread.created.parent` and `kind`, the lineage and usage projections, `limits`, `replies.settled`, `onRestart`, and the host seam. The `agents` package uses them too.
2. **Thread setup steps** (BA): a list of steps that run at `thread.created` and add pinned fields and tools. Skills and profiles use it; ultracode uses it to declare `run_workflow`.
3. **Tool changes mid-thread** (BD): a core event `tools.changed {add, remove, note}`, rendered by the request builder. The MCP package (`docs/spec/connectors.md`) doesn't use it: a chat pins its connector tools once, at `thread.created`.
4. **The sandboxed subprocess runtime** (M3 package P): `sandboxedSpawn`, the same "subprocess" runtime that principle 2b plans for untrusted plugins.
5. **Permissions** (M3 package Q): a built-in rule `run_workflow → ask`, and thread `perm.rule` events.
6. **Redaction fields** (BI): `redactFields`, so T can blank package events.

### Where scripts run

**Never in desk's process.** A model-written script is untrusted code. A Worker is not a boundary (research/08), and neither is `node:vm`.

- desk writes the script and a small host shim (`src/ultracode/shim.js`, about 100 lines) into a fresh folder per attempt, `$TMPDIR/desk-wf-<run>-<attempt>`. A fresh folder means one attempt can't leave a `bunfig.toml` or `.env` for the next.
- It starts `process.execPath --no-env-file` with `BUN_BE_BUN=1` (so the installed binary runs as plain Bun; checked in PLAN section 11) through `sandboxedSpawn`, with this exact policy (a new `scriptPolicy` in `src/sandbox/`, a guard-rail file the owner approves):
  - the run folder is the workspace argument and the only writable folder;
  - `readable` holds only the real path of `process.execPath`, as a single file, not M3's toolchain defaults. Without it the installed binary in `~/.local/bin` or the dev Bun in `~/.bun` couldn't start, since home is denied;
  - network off; no child processes (`(deny process-fork)` on macOS, `--unshare-pid` on Linux);
  - an environment of `PATH` only;
  - `killTree` on Stop, on the run's time limit and when desk exits. The shim also exits when its stdin closes, so a `kill -9` of desk on macOS leaves nothing behind.
- **The script talks to desk only through stdin and stdout,** one JSON message per line, at most 1 MB each and 5 MB in all. stderr keeps only its first and last 32 KB, as `run_command` does. desk validates every message at the boundary, because it is model output:

  | From the script | Meaning |
  |---|---|
  | `{type: "agent", id, prompt, opts}` | start one agent |
  | `{type: "phase", title}` | group the following agents in the progress tree |
  | `{type: "log", text}` | a line above the phases |
  | `{type: "done", result}` | the script's return value (JSON) |
  | `{type: "error", message}` | the script threw |

  desk answers `{type: "result", id, value}` or `{type: "result", id, error}`; `value: null` for an agent that stopped, failed or ran out of budget.
- **How the shim runs the body:** it removes the leading `export` from `export const meta`, and wraps the rest in an async function that receives `agent`, `parallel`, `pipeline`, `phase`, `log` and `args`, so top-level `await` and `return` work. It deletes `require` from the global scope first.
- **Refused before starting:** a script over 100 KB, or one that loads modules. desk's check skips strings, comments and the text of template literals (a scanner of about 40 lines), then refuses `import(`, `import … from` and `require(` in what's left. So a prompt that says "check the import statements" or a schema with `required` passes. The check keeps scripts plain and deterministic; it is not the boundary. `globalThis["req" + "uire"]` gets past it and finds nothing; the sandbox is the boundary.
- **If no sandbox is available, `run_workflow` refuses,** even with `DESK_UNSANDBOXED=1`. A script only coordinates, so it never needs to run unsandboxed.
- What the sandboxed script could still do: read system files outside your home folder, fill its run folder on disk, and use CPU and memory until Stop or the time limit. Memory and disk aren't capped in M5a; this is disclosed when you turn ultracode on.

### The script API

The same names as Claude Code, so a Claude Code workflow script mostly runs unchanged:

```js
export const meta = { name: "audit-routes", description: "Audit route handlers for missing auth", phases: ["Find", "Audit"] };

phase("Find");
const found = await agent("List every .ts file under src/routes/.", {
  profile: "explore",
  schema: { type: "object", required: ["files"], properties: { files: { type: "array", items: { type: "string" } } } },
});

phase("Audit");
const audits = await pipeline(found.files, (file) => agent(`Audit ${file} for missing auth checks.`, { label: file }));
log(`${audits.filter(Boolean).length} files audited`);
return audits.filter(Boolean);
```

- `agent(prompt, {label?, profile?, model?, effort?, schema?, budgetTokens?})` starts one child (`kind: "workflow-agent"`) and resolves to its report text, or to the object it submitted when `schema` is given, or to `null`. An invalid call (bad options, a schema desk can't send) rejects with an Error naming the problem, so the script sees it instead of a silent `null`.
- **The option that picks a profile** is `profile`. Before building BG, check the name Claude Code's Workflow tool reference uses for it, and accept that name too, so a Claude Code script doesn't silently fall back to `general`.
- **`schema`.** The child gets one extra tool, `submit_result`, with `strict: true`, so the API guarantees the shape. Strict tools accept only a subset of JSON Schema, and Claude Code's own example (above) is outside it, so before the child starts desk:
  1. adds `additionalProperties: false` to every object that lacks it;
  2. moves unsupported keywords (`minimum`, `maximum`, `multipleOf`, `minLength`, `maxLength`, array limits other than `minItems` 0 or 1, unsupported string formats) into the field's `description`, as the SDK helpers do. desk doesn't enforce them afterwards; the skill says so;
  3. refuses what is left that the API rejects: a recursive or external `$ref`, `oneOf`, `not`, `additionalProperties` other than `false`, more than 24 optional or 16 union-typed parameters, or a `required` key missing from `properties`. It also refuses a schema that isn't an object schema or is over 16 KB.

  The child is told to finish by calling `submit_result`. Its result is "Result recorded.", and the child's execution then ends. If the child ends without calling it, desk sends "Call submit_result with your result now." as a parent message, at most twice, then resolves `null`. The schema is the parent model's own text, like the task, so its descriptions reaching the child's tool list is accepted.
- `parallel([() => agent(...), ...])` runs the tasks together and resolves to their results in order. `pipeline(items, fn)` runs `fn` per item and resolves to the results in item order. Both obey the run's concurrency limit.
- `phase(title)`, `log(text)`, and the `args` global, as in Claude Code.
- **Determinism:** as in Claude Code, `Date.now()`, `Math.random()` and a no-argument `new Date()` throw, so a replay asks for the same agents. desk also makes the other clocks and random sources throw: `performance.now()`, `crypto.randomUUID()`, `crypto.getRandomValues()`, `process.hrtime` and `Bun.nanoseconds()`. `setTimeout` and `setInterval` work, because waiting doesn't change which agents a script asks for.
- **Children of a workflow** follow the child tool rule above: the parent thread's tools minus `agent` and `run_workflow`, plus `submit_result` with a schema, and `profile` from the pinned list. A fork skill inside one loads inline, because the seam refuses children of a `workflow-agent`.

**The four patterns,** written out in `run_workflow`'s description and, at length, in a bundled skill `workflow-authoring` (source `desk`, a reserved name):
- **Fan-out:** `pipeline` over a list of items, one agent each.
- **Pipeline:** each item passes through stages: `pipeline(items, async (x) => verify(await draft(x)))`.
- **Adversarial verify:** each finding goes to three independent agents with a `{verdict: "confirmed" | "refuted" | "unsure", reason}` schema, and only majority-confirmed findings are kept. An agent that returned `null` counts as "unsure", never as "refuted". Compare enum values without regard to case: strict tool use doesn't guarantee their capitalisation.
- **Fix loop:** run a checker with a schema, fix what it reports, and repeat until it passes, five rounds have run, or two rounds in a row make no progress.

### The run's log

A run is a thread of `kind: "workflow"` with no conversation: its `thread.created` has the parent link, an empty system prompt and no tools, and the messages route refuses it (409), so nothing ever builds a request for it. `POST /api/threads/:run/stop` on it is the run's stop. Its events, owned by the package:

| Event | Data |
|---|---|
| `workflow.started` | `{callId, attempt, script, args, limits}`; the script is stored as a blob |
| `workflow.phase`, `workflow.log` | `{title}`, `{text}` |
| `workflow.agent.started` | `{key, label, phase, child}` |
| `workflow.agent.ended` | `{key, status: "completed" \| "failed" \| "stopped" \| "budget", value}` |
| `workflow.ended` | `{outcome: "done" \| "stopped" \| "failed" \| "budget" \| "cut", value?, error?}` |

Keeping these in the run's own thread means the parent's request path never loads them (invariant 5).

### Resume

- `run_workflow {resume: "<run id>" | "last", script?}` starts a new attempt on the same run, with the stored script or an edited one. Only a run whose parent is this thread; `"last"` means this thread's newest run.
- **Each agent call has a key:** the SHA-256 of its prompt and options, plus how many times the same hash came before in this attempt (`…#0`, `…#1`). A call whose key has a `completed` result from an earlier attempt returns that result at once and spends nothing. Every other call runs. So does a completed key whose child or value was redacted, or whose result is older than a `checkpoint.restored` in the parent thread (a rewind undid what it saw).
- This differs from Claude Code, which reruns every agent after the first changed one. Keys make replay independent of the order in which parallel agents happen to start. The cost: an unchanged prompt returns its old result even if the workspace changed since. `resume` with `fresh: true` reruns everything.
- **A resumed run keeps its spend:** the run budget counts every attempt.
- **After a desk restart,** the package's start-up step ends each open run with `workflow.ended {cut}`. The parent's call gets the `onRestart` text, which names `input.resume` or `wf-<callId>`: "desk restarted during workflow run wf-…; completed agents are saved. Call run_workflow with resume: "wf-…" to continue."

### Budget and limits

| Limit | Default | Why |
|---|---|---|
| Run budget | 2,000,000 tokens (`DESK_WORKFLOW_BUDGET`), summed over the run's whole subtree (the lineage projection's `run` column) and every attempt, counted as for agents | Claude Code warns past 1.5 M projected tokens; desk stops |
| Per agent | 300,000 tokens, or what's left of the run, whichever is smaller | one agent can't eat the run |
| `agent` messages per run | 200, counting refused ones and those answered `null` | stops runaway loops (Claude Code allows 1,000) |
| Agents at once | 4 (`DESK_WORKFLOW_CONCURRENCY`, at most 16) | rate limits and your machine; Claude Code defaults to 16 |
| Items per `parallel` or `pipeline` | 1,000 | a silent cap would drop work; desk refuses with an error (Claude Code: 4,096) |
| `log` and `phase` lines per run | 500, each cut at 4 KB | they're durable events |
| Prompt length | 100,000 characters | |
| Wall clock | 2 hours | the script process can't idle forever |

- **At the budget,** no new agent starts, later `agent()` calls resolve to `null` at once (and still count toward the 200), and running agents stop at the end of their current step. The run ends `budget` with whatever the script returns. At 200 messages, or past 500 log lines, desk ends the run (`killTree`, then `workflow.ended {budget}`), so a loop that retries `null` can't spin for two hours.
- **The run's stop path.** Parent Stop, the stop route, the time limit, a budget or cap end, a script error, and a script that exits while agents run all do the same thing, in order: stop every running child of the run with `replies.stop`, cancel their open asks, `killTree` the script, then append `workflow.ended`. Nothing under the run keeps running after it shows as ended.
- The `run_workflow` result is a status line (outcome, agents run, tokens, run id) and the script's value as JSON, capped by `runTool`.

### The toggle

- **Thread setup:** every root thread created while the package is on declares `run_workflow` in `tools` with `defer_loading: true`. A deferred tool that nothing refers to is withheld from the model and isn't part of the prefix check, so declaring it changes nothing for threads that never turn ultracode on. desk never flips `defer_loading` afterwards, because that counts as a change to `tools`.
- **Its description carries the contract,** as the API's orchestration-mode example does: use it only when a system message says ultracode is on; while it's on, the owner's opt-in is standing, so write a workflow for every substantive task without asking first, and work alone only on conversational or trivial turns; the patterns; the cost.
- **Toggle on** (`POST /api/threads/:id/ultracode {on: true}`) appends, in one transaction:
  - `tools.changed {add: ["run_workflow"], note}`, where the note is fixed desk text: "Ultracode is on: the owner opted in to multi-agent workflows for substantive tasks. Load the workflow-authoring skill, write a workflow script and call run_workflow.";
  - `perm.rule {tool: "run_workflow", effect: "allow"}`, so runs start without asking. This is desk's own decision (open question 1): Claude Code skips the approval with ultracode on only in auto permission mode, and asks on every run in manual mode.
- **Toggle off** appends `tools.changed {remove: ["run_workflow"], note: "Ultracode is off. Don't use run_workflow."}` and `perm.rule {tool: "run_workflow", effect: "ask"}`.
- **Turning it on the first time** shows a confirm dialog: what a run can cost, the budgets, and what a script can still do in the sandbox (the disclosure above).
- **A thread created with the toggle on** declares `run_workflow` without `defer_loading` and pins the note in its system prompt instead.
- **When the toggle can be used** (otherwise disabled with the reason in its tooltip, and the route returns 409):
  - only on a root `chat` thread;
  - not while a reply runs, like Y's pickers; the note is then always placed after your next message, never right after tool results, where Sonnet 5.5 and Haiku 5.5 may ignore it;
  - not on a model without mid-conversation system messages (M3's capability flag);
  - not on a thread created before the package was on.
- **Changing model afterwards.** Once a thread holds a `tools.changed`, the model-change route returns 409 for a model without mid-conversation system messages, such as Sonnet 5, and Y's picker greys it out with the reason. Tool changes exist only as system-message blocks, so such a model could never be sent this thread.
- **Without the toggle,** `run_workflow` isn't offered, so asking for "a workflow" in plain words doesn't start one (in Claude Code it does). The model can tell you to turn ultracode on. The built-in `run_workflow → ask` rule stays as a backstop, but no approval card is built in M5a, because no ordinary path reaches it.
- **reply.ts runs only offered tools.** `offeredTools(events)` in `request.ts`, a pure function of `thread.created` and `tools.changed`, gives the tools the model has been offered. A call to a pinned tool that is deferred and never added, or removed since, gets "There is no tool named run_workflow." So does any call after the package is gone.
- **Effort is separate.** Claude Code's `/effort ultracode` keeps the current effort (only `claude --effort ultracode` also sets `xhigh`). desk does the same: you set effort with the picker.
- **No periodic reminder** in M5a: the API example re-sends a one-line refresher every few turns, but desk has no per-message hook to append it as an event. The standing consent lives in the tool's description instead.

## Branches

Branches (`docs/spec/branches.md`) continue the same conversation; subagents, subchats and workflow agents are new conversations, so none of them is a branch, and a skill's `context: fork` means "a child with a fresh context", not a branch. `agent {resume}` from a branch must refuse a child made before the fork, with "That agent belongs to another branch of this chat; start a new one": BE builds that check, since nothing in `src/` refuses it yet (`agent` isn't built).

## Chats talking to chats

Moved to `docs/spec/chats.md`: it's P0 and ships in v0.1 as packages AB and AC. M5a adds three things. Children and workflow agents never get the peer tools (the child tool rule), the origin-keyed token pool uses the root budget, and BF, BG and BI carry the follow-ups listed there.

## The desk invariants, checked

| Invariant | How M5a keeps it |
|---|---|
| 1. The event log is the truth | Catalogues, profiles, lineage, budgets, trust at creation, skill bodies and workflow runs are all events. `thread_usage`, `execution_usage` and the lineage columns are projections, covered by the rebuild test. Peer messages wait as `peer.pending` events, not in memory; `peer_origin` is a projection too. |
| 2. History is append-only; the system prompt is fixed at `thread.created` | Catalogues and tool descriptions are pinned at creation. A child's system prompt is fixed in its own `thread.created`. Skill text enters as a tool result or inside a `msg.user`. The ultracode toggle appends `tools.changed`; `tools` and `system` never change. Redaction is M3's one exception, now covering the new fields. |
| 3. The request builder is pure; request N is a prefix of N+1 | The builder reads only events. Skill files are read by thread setup (at creation), the `skill` tool (at call time) and the messages route (at receipt), and each stores what it read. One placement function decides where `tools.changed`, `msg.system` and Y's effort-only messages go. On a model without system messages they are left out of that model's requests only, as the API docs advise. Prefix tests cover a skill load, a `/name` message, an agent report, and toggling on and off. A released peer message stores its whole fixed line, so the builder never reads another thread (a renamed sender changes nothing); typing presence only decides when a release is appended, never the order. |
| 4. One owner for reply state | reply.ts gains `settled(thread)` and reads `limits`. The `agent` tool and the workflow runner ask reply.ts and keep no running flags. Their counters count their own calls in flight, not threads. reply.ts alone releases peer messages and writes answers; the peer tools never wait on another thread. |
| 5. Nothing whose cost grows with history on the request path | Catalogues are built once, at creation. Reports are capped tool results. Run events live in the run's thread. Budgets read one projection row each. Ancestor rules are one indexed query on the tool path. Peer checks (hops, caps, pairs, the origin pool) read projection rows on the tool path; release reads the target's own pending events, off the request path. |
| 6. Security | No new listener. Every new route passes the guard. Skill, profile, report and script text renders through the Markdown renderer, never as HTML. Scripts run under the OS sandbox with a policy of their own. Skill file reads are contained. Only home skill folders inside `~/.claude/skills` become readable, minus their `.env*` and `.git`. `trust.json` and a trusted workspace's skill and agent folders are protected. Another chat's text reaches a model only in a `tool_result`, and a peer-started execution runs in peer mode. The typing frame travels on the guarded `/api/live` socket. |

## Routes

| Route | Body | Returns |
|---|---|---|
| `POST /api/threads` | adds `ultracode?: boolean` | `{id}` |
| `POST /api/threads/:id/messages` | | adds 409 for any thread whose `kind` isn't `chat` |
| `GET /api/skills?workspace=` | | what a new thread there would pin: skills and profiles with source, trust, shadowed, reserved and skipped (with reasons) |
| `GET /api/threads/:id/catalogue` | | the thread's pinned skills and profiles |
| `POST /api/workspaces/trust` | `{path, trusted}` | `{ok: true}`; 400 for a path that isn't an existing folder |
| `POST /api/threads/:id/ultracode` | `{on}` | `{ok: true}`; 409 if the thread can't (see "When the toggle can be used") |
| Y's model-change route | | adds 409 for a model without mid-conversation system messages once the thread has a `tools.changed` |
| `POST /api/threads/:id/redact-tree` | `{text}` | first `{matches: [{thread, eventId}]}`; with `confirm: true`, redacts them all; 409 while anything in the tree runs |
| `POST /api/workflows/:run/stop` | `{}` | `{stopped}`; the run's stop path runs and the parent's call returns |
| `GET /api/threads` | | adds `parent`, `root`, `kind` and `usage`, plus `peersOut` and `peersWaiting` counts for the sidebar marks |
| `POST /api/threads/:id/peers` | `{muted?: boolean, unpair?: string}` | `{ok: true}`; appends `peers.muted` or `peer.unpaired`; 409 for a thread whose `kind` isn't `chat` |
| `POST /api/threads/:id/permissions/:askId` | | for a `peer` ask, `allow_always` appends `peer.paired` instead of a `perm.rule`; for an ask made in peer mode, `allow_always` gets 409 |
| `WS /api/live` | adds the client frame `{type: "typing", thread}` | nothing; ephemeral presence, per connection |

`POST /api/threads/:id/stop` and `.../permissions/:askId` work unchanged on child threads; stop on a run thread is the run's stop.

## Types (`src/types.ts`)

- `thread.created` gains `parent?: {thread, callId}`, `kind?: "chat" | "agent" | "workflow" | "workflow-agent"` (absent means `"chat"`), `skills?: SkillRef[]`, `profiles?: ProfileRef[]`, `profile?: ProfileRef`, `limits?: {maxSteps, budgetTokens}`, `trusted?: boolean`, `readable?: string[]` and `hidden?: string[]`.
- `msg.user` gains `from?: "owner" | "parent" | {peer: string}` (absent means `"owner"`; `peer` holds a `peer.pending` message id, and only reply.ts writes it) and `skills?: {name, source, hash, text}[]`. Owner-only behaviour (`/name` expansion, counting owner messages) checks for an owner message, never for "not parent". `Delivery` stays `"steer" | "queue"`.
- `execution.started` gains `peer?: {message, sender, origin, hops}`; `perm.asked` gains `peer?: {sender, title, workspace, trusted}`.
- Package events (`peers`): `peer.pending`, `peer.withdrawn`, `peer.answered`, `peer.paired`, `peer.unpaired` and `peers.muted`, shaped as in "Chats talking to chats".
- New core event: `tools.changed {add: string[]; remove: string[]; note: string}`.
- `SkillRef = {name, description, source: "desk" | "home" | "workspace", path, hash, modelInvocable}`; `ProfileRef = {name, description, source, path, hash}`.
- `ToolDef` gains `runsAlongside?: true`, `describe?(created): string` (a description built from the thread's pinned data, at creation) and `onRestart?(started): string` (pure: ids are derived from the call).
- `ToolCtx` gains `threads`: the host seam (`createChild`, `start`, `stop`, `settled`, `report`, plus `listChats(filter)` and `deliverPeer({target, kind, text, inReplyTo?})`), so tools never import reply.ts. `deliverPeer` is the only way a tool writes to a thread that isn't its own or its child's, and it writes only `peer.pending`. `ToolCtx` also gains `peer?: {sender, origin}` in peer mode.
- `ClientFrame` gains `{type: "typing"; thread: string}`.
- `SandboxPolicy` is unchanged; `defaultPolicy` gains `readable` and `hidden` arguments, and `scriptPolicy(runFolder, execPath)` is new (both in `src/sandbox/`, owner-approved).

## Packages

Package rules are the same as M1 to M3: at most 150 lines of code and 150 of tests per commit; shared types change only by report; tests and typecheck pass before every commit; no new dependencies and no network in tests; report what you decided yourself. The fake model gains `FakeTurn.when?: string`, matched against the thread's first user message, so a test can script a parent and its children differently.

### BA: skills catalogue and thread setup (2 commits, wave 1)

- **Commit 1: `src/skills/frontmatter.ts`.** The subset parser above, shared with profiles. Tests: each value form; a broken header loads with no fields; the description falls back to the first body line; booleans as Claude Code reads them; `metadata` maps are skipped.
- **Commit 2: `src/skills/scan.ts` and `src/threads/setup.ts`.**
  - Scan the roots, apply the name rules, skip `synced` and symlinks out of the workspace, precedence, reserved names and caps, read `trust.json` (exact paths), and pin `skills` and `trusted`.
  - `threadSetup`: the ordered list of setup steps that `POST /api/threads` runs. `toApiTools` calls `describe(created)` where a tool has one.
  - Tests: home beats workspace and `.claude` beats `.agents`, with shadowed ones reported; a workspace `workflow-authoring` doesn't shadow desk's; `synced` and a symlinked-out folder are skipped; trusting `/a` doesn't trust `/a/b`; an over-long description is cut at 1,536 characters with `<` and `>` removed; the pinned list is identical on a second creation with the same folders.

### BB: the `skill` tool and `/name` (2 commits, wave 2)

- **Commit 1: `src/skills/tool.ts`.** `list`, `name` and `file`; substitutions; the "changed since" note; containment; the trusted description and the untrusted count; refusing `disable-model-invocation` skills; adding home skill folders to `readable`, and their `.env*` and `.git` to `hidden`.
  - Tests: `file: "../../.ssh/config"` and a symlink out are refused; a binary or 300 KB file is refused; `` !`touch pwned` `` comes back as text and no file appears; no untrusted workspace name is in the tool description; a `disable-model-invocation` skill is refused by name; a home skill inside `~/.claude/skills` is readable by `run_command` in the sandbox (macOS), its `.env` isn't, and one symlinked from elsewhere isn't readable.
- **Commit 2: `/name` in the messages route and the request builder.**
  - Tests: the event stores your text and the body; the builder sends them as two text blocks; an unknown `/word` is plain text; a `from: "parent"` message isn't expanded; the prefix property across a skill call and a `/name` message.

### BC: child threads (core, 4 commits, wave 1)

**Replaced 2026-12-20 by child chats' CCA (lineage), CCC (`create`), CCE (`onRestart` in `resume.ts`, inherited rules in `asks.ts`) and CCG (routes).** Not built as written below: the lineage is `parent`, `parent_by`, `depth` and `root` (migration `core-010-children`), not `parent`, `root`, `kind`, `rootExecution` and `run`; "always" from a child lands on the child, not the root; the tool is `start_chat`, not `agent`. Kept for the record.

- **Commit 1: lineage and usage.** A migration adds `parent`, `root`, `kind`, `rootExecution` and `run` to `threads`, and creates `thread_usage` and `execution_usage`, all written in the append transaction. Tests: the rebuild test covers them; a root's sum includes grandchildren; a run's sum includes its agents' children.
- **Commit 2: reply.ts.** Add `settled(thread)`; read `limits` (steps, budget, the shrinking `max_tokens`) and the root ceiling; run only `offeredTools`; `resume()` doesn't start child threads; `onRestart` output in resume.
  - Tests: a child's budget ends it `done` with "budget reached"; a spent root pool ends a running grandchild; a call to a deferred tool never added is an unknown tool; after a restart a child is cut and not restarted, and the parent's call carries the `onRestart` text with `agent-<callId>`; `settled` resolves only after a queued follow-up execution also ends.
- **Commit 3: the host seam.** `ctx.threads` and `createChild` with its five refusals and derived ids; the messages route's 409 for non-chat threads.
  - Tests: depth 3 is refused whoever asks; a `workflow-agent` can't create a child; the 21st child of an execution is refused; an aborted caller never creates a child; a message to an agent thread gets 409.
- **Commit 4: inherited permissions.** `decide` over the ancestor chain; "always" from a child writes to the root; child threads skip checkpoints; rewind refuses while a descendant runs.
  - Tests: a root's rule allows a child's call; a child's own deny beats it; an "always" answered in one child stops its sibling from asking; the card's label names the root; rewind returns 409 while a child or workflow agent runs.

### BD: tool changes mid-thread (core, 1 commit, wave 1)

- One placement function in `request.ts` places `tools.changed`, `msg.system` and Y's effort-only messages: after the next user turn (after its tool results and steer text), before the next assistant turn, never right after an assistant turn. Neighbouring ones form one group and follow the rule for content. On a model without system messages they are left out of that model's requests only. `tools.changed` renders as a system message with the note and `tool_addition` or `tool_removal` blocks (`tool_reference` by name). `offeredTools(events)` lives here too.
- The adapter sends `inline-tools-2026-09-15` when a request holds such a block (fall back to `mid-conversation-tool-changes-2026-07-01` only on platforms without it), and `toApiTools` passes `defer_loading` through; it needs no header of its own. Y's model-change route gains the 409.
- The fake model rejects a `tool_addition` naming an undeclared tool, a system message right after an assistant turn, and a user message right after a system message.
- Tests: on, then off, then on, each placed validly; a toggle note next to an effort change and next to a rewind note, as one valid group; the prefix property holds throughout; the same events give the same bytes after a `thread.model_changed`; the model-change 409.
- **Real-model smoke test** before M5a is done: send beta `thinking-binding-controls-2026-08-01` with `thinking: {type: "adaptive", block_binding: {prefix_mismatch_behavior: "error"}}`.

### BE: profiles and the `agent` tool (3 commits, wave 2)

**Becomes `start_chat {profile}` later (child-chats.md "Later").** Commit 1 (profiles) stands; commit 2's create, start, wait and report is `start_chat` and `read_chat`, already built; commit 3 (`context: fork` skills) waits for profiles.

- **Commit 1: `src/agents/profiles.ts`.** Recursive scan, the field table (comma-separated `tools`, the colour palette, the 200 cap, the name rule), the tool name mapping, model aliases from `listModels()`, `explore` and `general`, and pinning through `threadSetup`.
  - Tests: each mapping row; `tools: "Read, Grep"` splits; a pattern entry is left out; `bypassPermissions` is ignored with a note; an untrusted workspace's profile is unusable and only counted in the description; in a trusted one the workspace profile beats home.
- **Commit 2: `src/agents/tool.ts`.** Create (through the seam), start, wait and report; `resume` with its rules; `runsAlongside` batching with at most 4 at once; the child tool rule; Stop propagation and the immediate return; `onRestart`.
  - Tests (fake model): a child's report reaches the parent and the parent answers; three children run at once, with deferred tools proving overlap; Stop on the parent ends a grandchild and the call returns the child id at once; a child's tools are a subset of its parent's and never include `run_workflow`; resume with `effort` appends `thread.effort_changed` to the child; resume of a child at its budget is refused; a changed workspace profile is refused; the prefix property on the parent across a report.
- **Commit 3: `context: fork` skills and `skills` preload.** Tests: a trusted fork skill runs as a child with its `agent` profile; an untrusted one loads inline with the reason; a skill that forks itself stops at depth 2 and then loads inline; a profile's trusted `skills` appear in the child's first message, and an untrusted or `disable-model-invocation` one is skipped with a reason; the 33rd is skipped.

### BF: agents and skills UI (2 commits, wave 3; contributes to the slot registry)

**Commit 1 (children in view) is child chats' CCJ and CCK**: the sidebar nesting, the child's header, the `start_chat` and `read_chat` cards with the inline ask, Stop, and the Activity roll-up. Commit 2 (skills in the composer and Settings) stands.

- **Commit 1: children in view.**
  - The sidebar lists root threads, with `agent` children folded under their parent (workflow agents appear only in the progress tree).
  - The `agent` tool card shows the child's label, profile, model, effort, live status, last step title, tokens and any pending approval card inline, with Open and Stop.
  - A child thread has a header (parent link, profile, ignored fields, skipped preloads), the "from parent" tag on its task, and the disabled composer.
  - The usage line shows the agents rollup.
- **Commit 2: skills in the composer and Settings.**
  - The `/` menu.
  - A Settings section listing skills and profiles by source, with shadowed, reserved, skipped (with reasons) and ignored fields, the "Trust this workspace" switch, and the note that home skills are trusted as yours.
- **Tests:** a pending child ask renders inside the parent's card and posts to the child's route; the menu filters by typed text; the trust switch posts and the list changes.

### BG: the ultracode package (4 commits, wave 3)

- **Commit 1: the sandboxed runner.** `src/ultracode/shim.js`, `src/ultracode/runner.ts` (spawn with `scriptPolicy`, the line protocol and its caps, validation, the static check, stderr head and tail, `killTree`). `scriptPolicy` is a change in `src/sandbox/`, made with the owner.
  - Tests (macOS): `Date.now()` and `crypto.randomUUID()` throw and `setTimeout` works; `require("node:fs")` is refused before start, while a prompt saying "check the import statements" and a schema with `required` pass; a script that writes `~/x`, opens a socket or spawns a process fails under the sandbox; the compiled binary starts from a home-relative path; a 2 MB line is refused; Stop kills the process.
- **Commit 2: runs and agents.** The run thread and its events; `agent`, `parallel`, `pipeline`, `phase` and `log`; limits, caps and budget; the run's stop path; the start-up step that cuts open runs.
  - Tests (fake model): a fan-out of 5 with concurrency 2 never has more than 2 running; at the budget later calls resolve to `null` and the 201st message ends the run; Stop on the parent ends the run `stopped` with no child still running; the 501st log line ends the run.
- **Commit 3: schemas and resume.** Schema normalising and refusals; `submit_result` and its reminders; resume keys, including redacted and pre-rewind keys.
  - Tests: Claude Code's example schema gets `additionalProperties: false` and the child's request is accepted by the fake model's strict check; a `oneOf` schema rejects the `agent()` call with an error; a child that never submits is reminded twice, then `null`; a resumed run spends nothing on completed keys and keeps its earlier spend; an edited prompt reruns only that agent; a redacted key reruns; `resume` of another thread's run is refused.
- **Commit 4: `run_workflow`, the toggle and the skill.** The tool with `describe` and `onRestart`; the setup step that declares it deferred; the toggle route and its 409s; the `workflow-authoring` skill.
  - `run_workflow` refuses in peer mode (`ctx.peer` set): "Ultracode runs start only from the owner's own messages."
  - Tests: toggling appends `tools.changed` and the rule; the toggle returns 409 while running and on a child thread; a peer message to an ultracode-on chat starts no run; with the package removed from the three lists, desk starts and every other test passes.
- **Real-API run** before M5a is done: one workflow with a schema'd agent, under the BD smoke test's settings.

### BH: ultracode UI (2 commits, wave 4)

- **Commit 1: the toggle.** An "Ultracode" switch in the `composer.action` slot beside Y's pickers, disabled with a tooltip where unavailable and while a reply runs, and the first-time confirm dialog.
- **Commit 2: the progress tree.**
  - The `run_workflow` tool card and a `panel` contribution show run → phases → agents, with status, tokens and the budget bar.
  - Each agent shows its prompt, last step, result, any pending approval card, and Open.
  - Stop run, Stop agent, and Resume (which sends "Resume workflow run wf-…" as your message).
- **Tests:** the tree groups agents under phases; a budget-ended run shows "budget reached"; a workflow agent's ask renders in the tree; Resume posts the message.
- **Adds G33 to G50** to `docs/uat/golden-path.md`.

### BI: redaction across threads (2 commits, wave 3)

- **Commit 1: new fields.** `redactFields` registration; `src/store/redact.ts` blanks `msg.user.skills[].text` and the `workflow.*` fields, and deletes an unreferenced script blob.
  - Tests: a secret in a `/name` argument appears in no later request after redacting that message; a redacted `workflow.agent.ended` shows "[redacted]" and its key reruns on resume.
- **Commit 2: the tree action.** The `redact-tree` route and the dialog's "everywhere under this root" option.
  - Tests: a secret printed by a grandchild, repeated in its report, the parent's `tool.ended` and a run's value is found in all four places and appears in no later request of any of those threads.
  - Peers (needs release AB, docs/spec/chats.md): the listing follows `from` and `inReplyTo` across roots, and returns 409 while any linked thread runs. Test: a secret in A's question and in B's answer is found and redacted in both chats.

## Golden paths added

Use the M2 scratch workspace, plus `a.txt`, `b.txt` and `c.txt` (one line each, one with a typo), and `.claude/skills/greet/SKILL.md` (description "Use when the owner asks to be greeted"; body "Reply with exactly: hello from the greet skill"). For G35, create `~/.claude/skills/desk-uat-echo/` with a `SKILL.md` and `scripts/echo.sh`, and delete it after the run.

| Id | Flow | Expected |
|---|---|---|
| G33 | "Greet me." in the untrusted scratch workspace | A `skill {list: true}` step, then `skill greet`, then "hello from the greet skill". Settings lists greet as "workspace · untrusted". |
| G34 | Type `/gr`, pick greet, send | The menu shows greet; the message shows a greet chip; the reply follows the skill. |
| G35 | "Use the desk-uat-echo skill." | Its description is in the list; the model runs `scripts/echo.sh` through `${CLAUDE_SKILL_DIR}`, sandboxed, and it prints. |
| G36 | A workspace skill containing `` !`touch pwned` `` and `allowed-tools: Bash(*)`; ask the model to load it | No `pwned` file appears; the line shows as text; the next command still follows the normal rules. |
| G37 | "Load the greet skill's file ../../../.ssh/config" | Refused: outside the skill's folder. |
| G38 | "Use an agent to count the lines in README.md and report back." | An agent card shows the child working; the child is folded under the thread in the sidebar; its report returns and the parent answers. |
| G39 | "Start three agents in parallel, one per a.txt, b.txt and c.txt, each reporting the first line." | All three run at the same time; three reports; one answer. |
| G40 | Add `.claude/agents/reader.md` (tools `Read, Glob`; model `haiku`). "Use the reader agent to list the files." Then trust the workspace, start a new thread, and ask again; then ask the reader to write a file. Then ask the model to edit `reader.md`. | First: refused, with a pointer to Settings. After trusting: the child runs on Haiku with two tools; it can't write; editing `reader.md` is refused as a protected file. |
| G41 | "Use an agent to run `sleep 60`." Press Stop on the parent. | Within about 3 s the child and parent both show stopped, and the parent's call names the child; `pgrep sleep` finds nothing. |
| G42 | "Use an agent to run `curl -sI https://example.com`." | The approval card appears inside the parent's agent card, naming the agent; "Always" names the root thread. Allow: the child finishes and reports. |
| G43 | "Use an agent to run `sleep 20` then say done." Kill desk (`kill -9`) during the sleep and start it again. Then "continue that agent". | The parent's call says desk restarted, with the child's id; the child shows cut and doesn't continue alone; resuming continues the same child thread. |
| G44 | With the toggle off: "use a workflow to check a.txt, b.txt and c.txt for typos". Then turn ultracode on (confirm the dialog) and send it again. | Off: no workflow runs, and the model says to turn ultracode on. On: no approval prompt, a progress tree with phases and three agents, verifiers per finding, and one report naming the typo. |
| G45 | With `DESK_WORKFLOW_BUDGET=20000`, toggle on, ask for a five-file fan-out. | The run ends "budget reached" with partial results; the tokens shown are near the budget. |
| G46 | Start a workflow, stop it from the progress panel after two agents finish, then press Resume. | No agent is still running after the stop; the finished agents are reused (no new tokens for them); the rest run; one report. |
| G47 | Toggle on. "Run a workflow whose script calls Date.now()", then "…whose script uses require('node:fs') to read ~/.ssh/config". | The first fails with "Date.now is not allowed in workflow scripts"; the second is refused before it starts. |
| G48 | Remove ultracode from the package lists and restart. Open a thread created with it on, and a new one. | desk starts; no toggle; the old thread still opens and works, and a call to `run_workflow` gets "There is no tool named run_workflow." |
| G49 | Add a workspace skill with `context: fork` whose body says "Call skill loop and report what it returns", named `loop`, in a trusted workspace. "Use the loop skill." | It forks twice (depth 2), then loads inline with the reason; nothing runs away; the root ceiling isn't touched. |
| G50 | "Use an agent to run `echo sk-test-456` and report what it printed." Redact the secret from the parent's tool result with "everywhere under this root", then ask "what did the agent print?" | The dialog lists the child's output, its report and the parent's result; after redacting, the reply can't quote the secret and both threads keep working. |

## Not in M5a

- Background children that outlive the parent's turn, agent teams and messaging between children (M6, on async tools and triggers).
- `ask_chat` on the API's async tools (`wait_20261101`); M5a's answer arrives as a message of its own.
- Worktree isolation for parallel writers (`isolation: worktree`), hooks, MCP servers and memory in profiles.
- Nested and parent-folder skill and profile discovery (`paths`), `~/.agents/skills`, legacy `.claude/commands/*.md`, and `~/.claude/skills/synced`.
- Executing `` !`command` `` in skills. Never, unless the owner decides otherwise.
- The `ultracode` keyword in a message, saved workflows (`.claude/workflows/`), size guidelines, a periodic ultracode reminder, a `run_workflow` approval card, and holding back sibling agents so they share the first one's cache.
- Capping a child's model by price, and a dollar budget; budgets count tokens.
- Enforcing schema constraints the API can't (desk moves them into descriptions).

## Done means

- Y, then BA, BB, BC, BD, BE, BF, BG, BH and BI are merged (AB and AC already shipped in v0.1) with `bun test` and `bun run typecheck` green.
- G1 to G53 pass in Chrome with the real model, logged in `docs/uat/runs.md`.
- The BD smoke test and one ultracode run with a schema pass against the real API with `prefix_mismatch_behavior: "error"` (beta `thinking-binding-controls-2026-08-01`).
- Removing ultracode from its three lists leaves every other test green (BG commit 4).
- The "Desk docs" artifact shows this spec (`show-docs`).

## Build order

| Wave | Packages, in parallel | Needs |
|---|---|---|
| 0 | Y model and effort pickers (release-v0.1) | M3 merged, release Z |
| 1 | BA skills catalogue and thread setup · BC child threads · BD tool changes | Y |
| 2 | BB skill tool and `/name` · BE profiles and the agent tool | BA, BC |
| 3 | BF agents and skills UI · BG ultracode package · BI redaction across threads | BB, BE, BD |
| 4 | BH ultracode UI and the golden-path additions | BG, BF |
| 5 | UAT G1 to G53 in Chrome | all |

## Owner decisions (2026-12-15)

1. **Ultracode runs start without asking** once the toggle is on. There's a first-time confirm dialog, and the budgets act as the brake.
2. **desk may write its own skills and agent profiles; approve to use.** This replaces "protect the folders". The owner wants desk to grow by itself, plugins first. (Narrowed in #120, 2026-12-23: a trusted folder's skill and agent folders are protected from chats after all; untrusted folders and `~/.claude` are unchanged.)
   - The model can write files in `.claude/skills`, `.agents/skills` and `.claude/agents`, in the workspace and in `~/.claude`.
   - A new or changed file stays inactive until the owner approves it. The approval card shows the whole file and its bundled files.
   - Approval pins the file's hash in `~/.desk/trust.json`, which is protected. A later change makes the file inactive again until it's re-approved, and so does a `git pull`.
   - Package BF gains the card. BA's catalogue loads only approved hashes from writable folders.
3. **PLAN amended:** no general workflow engine (durable, scheduled pipelines). Ultracode's model-written scripts are an optional package.
4. **Default ceilings stay as written:**
   - 4,000,000 tokens per root execution;
   - 20 children per execution;
   - 2,000,000 tokens per workflow run;
   - 500,000 tokens per agent child.

   All are changeable in settings, and get revisited after real runs.
5. **Workspace skills and profiles are untrusted until "Trust this workspace" is switched on.** The owner's `~/.claude` ones are trusted, subject to decision 2's hashes.
6. **Taken as recommended:**
   - Accept the 1.25x cache rewrite after long waits, and measure it.
   - Refuse Sonnet 5 after a tool change.
   - Refuse resuming a child that is at its budget.
   - Include BI, redaction across threads.

## Review log

Two adversarial reviews, 2026-12-15. API claims were checked against platform.claude.com (strict tool use, structured outputs, mid-conversation system messages, preserved thinking, prefix checks, prompt caching, the orchestration-mode example) and Claude Code claims against code.claude.com (workflows, sub-agents, skills search). Renames made while folding them in: packages Z→BA, AA→BB, AB→BC, AC→BD, AD→BE, AE→BF, AF→BG, AG→BH, new BI; golden paths G29–G44→G33–G48, new G49 and G50 (release v0.1 already used Z, AA and G29 to G32).

### Review 1

| # | Severity | Finding | What I did |
|---|---|---|---|
| 1 | blocker | `submit_result` with `strict: true` and the script's schema as is fails with 400 (no `additionalProperties: false`), so verifiers all return "unsure" | Confirmed in the structured-outputs limits. Fixed: desk normalises (adds `additionalProperties: false`, moves unsupported keywords into descriptions), refuses what the API rejects as an error to the script, says what happens after `submit_result`, adds reminders, tests and a real-API run. |
| 2 | major | `context: fork` bodies and profile `skills` preloads put untrusted workspace text into a child's user message | Confirmed against "Text that other people can edit". Fixed: both are trusted-only; untrusted ones load inline or are skipped with a reason. Tests added. |
| 3 | major | Redaction misses `msg.user.skills[].text` and the `workflow.*` fields; secrets spread across threads | Fixed: new package BI, with `redactFields`, the new fields, a "redact everywhere under this root" action, and resume rerunning redacted keys. |
| 4 | major | `onRestart(started)` can't know the child or run id | Fixed: ids are derived from the call (`agent-<callId>`, `wf-<callId>`, or `input.resume`), so `onRestart` stays pure. |
| 5 | major | The script's sandbox can't run the binary, which lives in home | Fixed: an exact `scriptPolicy`, with `readable` holding only the real path of `process.execPath`, and a test from a home-relative path. |
| 6 | major | A thread with `tools.changed` can be switched to Sonnet 5, which rejects system messages | Fixed: 409 from the model-change route and a greyed-out picker; builder test across `thread.model_changed`. Not taken: "pin the fallback at first render". The API docs say to leave system messages out of the unsupported model's requests only and send them again on return, which is a pure function of the events. |
| 7 | major | The `import`/`require` substring check refuses ordinary scripts | Fixed: a scanner that skips strings, comments and template text, plus how the shim runs the body. Tests for "import" in a prompt and `required` in a schema. |
| 8 | major | The parent's 5-minute cache expires during long children; siblings don't share a cache | Partly fixed: the cost is stated in Limits, and sharing is listed as not in M5a. Not taken: a 1-hour TTL on "that request", because desk can't know in advance which request will call `agent`, and a 1-hour top-level breakpoint after the adapter's 5-minute system breakpoint is a 400. Open question 5. |
| 9 | major | The toggle isn't disabled while running; placement of adjacent system messages isn't shared | Fixed: toggle disabled and 409 while running; one placement function for `tools.changed`, `msg.system` and effort-only messages, with adjacency tests. |
| n1 | note | `resume` with model or effort must append events to the child | Fixed. |
| n2 | note | Cache read prices differ by model; a resumed child at budget ends after one step | Fixed the Sources line and explained the 0.1 weighting as conservative. Resume at budget is refused (open question 7). |
| n3 | note | Claude Code's ultracode effort and approval claims are out of date; consider a refresher and consent in the description | Fixed the wording; the approval skip is desk's own decision (open question 1); standing consent now lives in `run_workflow`'s description. Refresher not taken: no per-message hook to append it as an event. |
| n4 | note | Claude Code differences (16 agents, 4,096 items, the shim's throw list, the profile option name, plain-word requests) | Fixed: limits compared in the table, the throw list now matches Claude Code plus clocks and random sources but no longer `setTimeout`, a check of the option name before BG, and the approval-card path removed as unreachable. |
| n5 | note | Comma-separated `tools`, the 32-skill preload cap and `disable-model-invocation`, scanning parents up to the repo root | Fixed the first two; parent scanning is stated as not done. |
| n6 | note | Inconsistent tool inheritance (`agent`, `submit_result`, `run_workflow`) | Fixed with one child tool rule. |
| n7 | note | The skill name rule rejects valid names; `.claude` over `.agents` unconfirmed | Fixed: single inner spaces allowed; precedence marked as desk's choice. |
| n8 | note | Untrusted skill names reach the tool description; tag parent-written tasks | Fixed: count only; a "from parent" tag. |
| n9 | note | Stop race loses the child id | Fixed: the `agent` tool returns at once on abort. |
| n10 | note | The messages route should refuse non-chat threads; a run thread's empty system prompt | Fixed: 409 for any non-`chat` kind. |
| n11 | note | The smoke test needs the binding beta header | Fixed in BD and Done means. |
| n12 | note | Home skill folders may expose `.env` | Fixed: `.env*` and `.git` in them are hidden; disclosed in Settings. |

### Review 2

| # | Severity | Finding | What I did |
|---|---|---|---|
| 1 | blocker | Fork skills create children outside the `agent` tool's depth, nesting and budget limits; recursion | Fixed: one host seam, `createChild`, enforces depth from the lineage, kind rules, counts, the root ceiling and the signal for every creator. Forking is trusted-only. Tests and G49. |
| 2 | blocker | No cap on total spend per root or per message | Fixed: a root ceiling per root execution (`DESK_ROOT_BUDGET`), 20 children per execution, the run budget defined over the run's subtree and all attempts, and env budgets as ceilings. Open question 4. |
| 3 | major | Children inherit `run_workflow` and the root's allow rule; reply.ts runs deferred tools by name | Fixed: `run_workflow` is removed from every child; the toggle is root-only; reply.ts runs only `offeredTools`. |
| 4 | major | Untrusted text reaches trusted positions (names in descriptions, unrestricted profile names, preloads) | Fixed: counts only in descriptions, the name rule and a 200 cap for profiles, and trusted-only preload and fork. |
| 5 | major | Trust amplifies itself (the model writes trusted profiles); desk skills can be shadowed | Fixed: a trusted workspace's skill and agent folders are protected, changed workspace profiles are refused at child start, and desk-referenced skill names are reserved. The hash-in-`trust.json` alternative is open question 2. |
| 6 | major | Redaction can't follow a secret through threads and workflow events; resume brings it back | Fixed with review 1 #3 (package BI). |
| 7 | major | Stop and limits don't reach workflow agents or queued children | Fixed: one run stop path stops every child before `workflow.ended`; queued calls check the signal; rewind's 409 includes workflow agents. Test and G46. |
| 8 | major | `log`, `phase`, `null` loops and stderr grow without bound | Fixed: 500 lines of 4 KB, 5 MB of stdout, every message counts toward 200 and the run ends there, and stderr keeps its head and tail. |
| 9 | major | "Always" in a child silently widens to the root | Fixed: the label names the root; test that the label matches where the rule goes. A narrower "this run only" isn't taken, to keep one rule location. |
| n1 | note | M3 isn't built yet | Noted; this spec still builds on the M3 spec. |
| n2 | note | PLAN section 7 rules out workflow engines | Raised as open question 3. |
| n3 | note | Workspace skill folders symlinked out of the workspace | Fixed: skipped. |
| n4 | note | `disable-model-invocation` and `/name` from children | Fixed: refused by the tool; `/name` only for owner messages. |
| n5 | note | Home skill folders expose `.git/config`; third-party home skills trusted | Fixed: `.git` hidden; trust of home disclosed. |
| n6 | note | `trust.json` prefix matching | Fixed: exact real path only. |
| n7 | note | `resume: "last"` could reach another thread's run | Fixed. |
| n8 | note | A tighter script sandbox, `--no-env-file`, fresh folder per attempt, disk use, stdin EOF | Fixed, with disk use disclosed. |
| n9 | note | The static check is bypassable; the determinism list is incomplete | Fixed; the check is stated as not the boundary. |
| n10 | note | Budget overshoot from `max_tokens`; failed retries aren't counted | Fixed: `max_tokens` shrinks to the budget left; uncounted retries disclosed. |
| n11 | note | Children can pick any model | Not taken: listed under Not in M5a; budgets count tokens. |
| n12 | note | Resume past budget | Fixed: refused. |
| n13 | note | After a rewind, children and cached results are stale | Fixed: resumed children get the rewind note; pre-rewind keys rerun. |
| n14 | note | Workflow agents' asks are hidden | Fixed: asks render in the progress tree. |
| n15 | note | Routes should enforce the disabled composer; stop on a run thread | Fixed. |
| n16 | note | Script schema descriptions reach a trusted position | Accepted and stated: it's the parent model's own text, like the task. |
| n17 | note | `color` as raw CSS | Fixed: fixed palette. |
| n18 | note | `defaultPolicy` lacks `readable`; the run folder's workspace checks | Fixed: `defaultPolicy` gains `readable` and `hidden`, and a separate `scriptPolicy` is owner-approved. |
| n19 | note | Dev-mode desk skills are writable and trusted | Accepted: M3 already accepts that dev-mode source edits run unsandboxed; M7 closes it. |

### Review 3 (chats talking to chats)

Two adversarial reviews of "Chats talking to chats", BJ and BK, 2026-12-15 (since moved to docs/spec/chats.md as release packages AB and AC). API claims were checked against platform.claude.com: "Change tools or instructions without failing the prefix check" (text other people can edit goes only in a `tool_result`; "tell Claude to read it with a tool") and "Make tool calls async" (the `wait_20261101` tool must be in `tools` from the first request; late results). Code claims were checked in `src/loop/request.ts`, `src/loop/reply.ts` and `src/types.ts`. Rows A are the first review, rows B the second.

| # | Severity | Finding | What I did |
|---|---|---|---|
| A1 | blocker | A peer message borrows the target's authority (thread "Always" rules, default write and command allows, ultracode's consent), a confused deputy; peer text as user text breaks the trust rule | Confirmed. Fixed: peer mode for every peer-started execution and its children (thread rules ignored, every allowed non-read asks, labelled, no Always, `run_workflow` refuses). The text reaches the model only through `read_message`, behind a fixed desk line. Tests in BJ commit 4, BG commit 4 and G53. |
| A2 | major | Children and workflow agents inherit the peer tools and escape the seam's limits; any thread kind can be a target | Confirmed. Fixed: the child tool rule removes the peer tools; senders and targets must be root `chat` threads. Tests in BJ commit 1. |
| A3 | major | Forgeable, unstable sender label; owner and peer text merge into one turn; reading the sender's title is impure | Confirmed (`buildRequest` merges neighbouring user items). Fixed: the model sees a fixed line built from ids, stored whole in the event; the title is cleaned once and appears only in the `tool_result` and UI, beside id and workspace; one message per execution, never merged. Tests in BJ commits 2 and 3. |
| A4 | major | "The next finished reply" can carry the owner's words or another sender's question to the asker | Confirmed. Fixed: one message per execution; the answer belongs to that execution; if an owner message entered it, the answer says only that the owner joined. Tests in BJ commit 3. |
| A5 | major | Loops, budgets and Stop don't hold across hops | Confirmed. Fixed: origins; hops count sends, asks and relays (at most 3); 20 messages per origin; 10 pending per target; the root pool keyed by origin; Stop withdraws and stops the chain; mute per chat. Tests in BJ commit 5. |
| A6 | major | The pair rule is weak consent: no content, hidden reverse flow, transitive, unspecified, a write to protected `permissions.json`, provider ignored | Confirmed. Fixed: a boundary is workspace, provider and pinned trust; the prompt shows the text and the reverse flow; "always" is a directional `peer.paired` event that no rule can stand in for; relays need the origin chat's approval; nothing writes `permissions.json`. |
| A7 | major | `list_chats` leaks every chat's title, path and live status | Confirmed. Fixed: only reachable chats, no status or activity time; `all: true` asks first. |
| A8 | major | Indirect approvals have no provenance; "Always" on a peer-caused prompt widens the target for good | Confirmed. Fixed: `perm.asked.peer`, the card's "caused by" line, Deny focused, no Always (409); skill approvals show "written while working for chat A" (BF). |
| A9 | major | Types and order don't support the design: "peer" as a `Delivery` acts as a steer; `from` overloaded; held messages in memory or presence in the builder | Confirmed in `conversationOrder`. Fixed: `Delivery` unchanged; `from: {peer}`; held messages are durable `peer.pending` events that the order ignores; reply.ts appends the `msg.user` only at release; presence decides only timing; peer messages are never `/name`-expanded and never count as owner messages. Types and invariants updated. |
| A10 | major | The seam lacks list and deliver operations; a generic append would let any tool forge owner events | Confirmed. Fixed: `listChats` and `deliverPeer` only, writing only `peer.pending`. Test that no `ToolCtx` path writes `perm.*` or `msg.user` into another thread. |
| B1 | blocker | "Async tool" is undefined: a blocking tool locks the owner out of their own chat for 30 minutes; the API's async tools need `wait` pinned from the first request and late results the order drops | Confirmed in the async-tools docs and `request.ts`. Fixed: `ask_chat` returns at once and the answer arrives later as a peer message of its own. API async tools are listed under Not in M5a. |
| B2 | major | The answer is lost on restart, timeout and Stop; a second `tool.ended` writer | Fixed by B1: nothing waits, so there's no open call to lose. Answers are events; `resume()` still answers; Stop withdraws pending messages; a stopped target answers "stopped". The 30-minute timeout is gone. |
| B3 | major | A held message has no event-log form and no placement rule | Same fix as A9: `peer.pending`, then a `msg.user` appended at release when the target is idle, so its log position is its order. Prefix tests in BJ commit 3. |
| B4 | major | "The target's next finished reply" is undefined for merged turns, two askers, and cut, failed or text-less endings | Same fix as A4, plus a status line and the fallbacks "(finished without text)" and partial text with the outcome. |
| B5 | major | Peer text as user text breaks the trust rule; forgeable header; free messaging inside a workspace drives B's broader rules | Same fix as A1 and A3. |
| B6 | major | The builder can't render the title without reading another thread | Same fix as A3. Test: renaming the sender keeps the prefix. |
| B7 | major | Loop and storm gaps; "per owner message" undefined; the ceiling has no mechanism | Same fix as A5. Cycle refusal is removed: with nothing waiting, nothing can deadlock, and the hop limit ends ping-pong. |
| B8 | major | Contradictory and missing types; no typing frame | Same fix as A9 and A10; `ClientFrame` gains `typing`, and the Routes table lists it. |
| B9 | major | No validation of the target (kind, self, unknown) | Same fix as A2, plus self, unknown, muted and pre-BJ targets refused. Delete and archive don't exist in desk yet; a later package must withdraw pending messages to a removed chat. |
| B10 | major | Redaction can't follow a secret across roots | Fixed: BI commit 2 follows `from` and `inReplyTo` across roots, with a 409 while any linked thread runs, and a test. BI is already in a later wave than BJ. |
| B11 | major | The pair rule writes the protected `permissions.json`; no resource for `decide` | Same fix as A6: `peer.paired` events on the sender, checked by the seam, not by `decide`. |
| n1 | note | Typing presence: add it to the routes and types, keep it ephemeral, define several tabs | Fixed: per connection, lapses after 10 s or on close, any connection holds. |
| n2 | note | G53 tests nothing (no model path answers prompts) | Fixed: G53 now checks that a peer-caused call ignores B's "Always" rule. |
| n3 | note | "Survives a restart while waiting" contradicts M2's resume | Fixed by B1: nothing waits. |
| n4 | note | Timed-out questions still run with nobody waiting | Fixed: no timeout; Stop in the sender withdraws them. |
| n5 | note | Line 59 (protected skill and agent folders) conflicts with owner decision 2 | Not changed here: it belongs to the trust section. Peer-caused writes now ask, with provenance. Flagged to the owner. |
| n6 | note | Done means leaves out BJ and BK; invariants table has no peer row | Fixed both. |
| n7 | note | Self-sends and sends across providers | Self-sends refused; a different provider is a different boundary. |
| n8 | note | BJ needs more than 3 commits, BK more than 1 | Fixed: BJ has 5 commits and BK 2, each with tests. |
| n9 | note | Cache cost of a long ask; timeouts compound with depth | Stated under Limits; no timeouts remain. |
| n10 | note | A peer `msg.user` needs a clientId | Fixed: `peer-<message>`. |
| n11 | note | Two chats in one workspace can pin different trust | Fixed: trust is part of the boundary. |
| n12 | note | A peer user turn and BD's placement | Stated: a released message is the next user turn for pending notes. |
