# M5a spec: skills and agents

Goal: desk can do three new things, each building on the one before it.
1. **Skills.** Your Agent Skills folders work in desk unchanged. The model sees a short list of them, and loads one only when a task needs it.
2. **Agents.** The model can hand a task to a child thread that has its own system prompt, tools, model and effort. The child works, then reports back. Children show under their parent, run side by side, and stop when the parent stops. Profiles come from `.claude/agents/*.md` files in Claude Code's format.
3. **Ultracode.** With a per-thread toggle on, the model can write a workflow script that runs many agents: fan-out, pipelines, adversarial checks, fix loops. desk runs the script in the OS sandbox and shows a progress tree. A token budget caps the run, and a stopped or cut run can be resumed. Ultracode is an optional package, not core.

The owner asked for this ahead of the plan ("a P1 would be nice to support ultracode mode... we will also need to support agents and skills"). It pulls the skills catalogue forward from M5, and sub-agents, profiles and spending caps forward from M6. The rest of M5 (AGENTS.md, compaction, MCP, panes and so on) and M6 (forks, triggers, inbox) keep their places.

Read first: `docs/principles.md`, `CLAUDE.md`, `docs/spec/m2.md` (the conversation rules), `docs/spec/m3.md` (the sandbox, permissions, checkpoints and redaction), `docs/spec/release-v0.1.md` (package Y), `docs/spec/ui-packages.md`, `src/types.ts`, `src/loop/request.ts`, `src/loop/reply.ts`, `src/tools/registry.ts`.

**Starts only after M3 is merged and G1 to G28 pass, and after release package Y.** M5a depends on M3's `sandboxedSpawn`, `decide` and approval card, and on Y's model and effort pickers. The owner noticed the pickers are missing from the composer, so Y comes first, as wave 0.

## Sources

Every format and API rule below comes from one of these, read on 2026-12-15:
- **Agent Skills format:** agentskills.io/specification (`name` and `description` required, three loading levels, `scripts/`, `references/`, `assets/`).
- **Claude Code skills:** code.claude.com/docs/en/skills (locations, precedence, every frontmatter field, `${CLAUDE_SKILL_DIR}`, `` !`command` `` injection, the 1,536-character listing cap, the reserved `synced` folder).
- **Claude Code subagents:** code.claude.com/docs/en/sub-agents (file format, precedence, every frontmatter field, nesting depth, permission prompts, resume).
- **Claude Code workflows and ultracode:** code.claude.com/docs/en/workflows (the script API `agent`, `parallel`, `pipeline`, `phase`, `log`, `args`, `meta`; `Date.now()` and `Math.random()` throw so replays repeat; resume rules; limits; size and cost warnings).
- **Claude API** (platform.claude.com, docs pages named here):
  - "Change tools or instructions without failing the prefix check": keep `system` and `tools` fixed; put updates at the end; **text that other people can edit goes only in a `tool_result` block**, never in `system`, a system message or user text.
  - "Mid-conversation system messages and tool changes": `tool_addition` and `tool_removal` blocks, `defer_loading: true`, the placement rule (right after a user turn, before an assistant turn), the beta headers `inline-tools-2026-09-15` and `mid-conversation-tool-changes-2026-07-01`, and "not a place for untrusted content".
  - "Prefix checks on thinking blocks": a deferred tool nothing has referred to isn't part of the check; `model` and `effort` aren't either.
  - "Per-message effort": `role: "system"` with `output_config.effort`, beta `mid-conversation-output-config-2026-07-01` (used by package Y).
  - "Prompt caching": the prefix order is `tools`, `system`, `messages`; cache reads cost 0.1 times base input, 5-minute cache writes 1.25 times.
  - "Strict tool use": `strict: true` makes tool inputs match the schema. Not read in full; check its schema limits before building AF.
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
| `desk` | skills shipped inside a desk package | yes | tool descriptions, system prompts |
| `home` | `~/.claude/skills/`, `~/.claude/agents/` | yes: you wrote them | tool descriptions, a child's system prompt |
| `workspace` | `<workspace>/.claude/skills/`, `<workspace>/.agents/skills/`, `<workspace>/.claude/agents/` | only if you trust the workspace | untrusted: tool results only; trusted: like `home` |

- **Trusting a workspace** is your decision, made in Settings and stored in `~/.desk/trust.json`, a protected file. No tool can write it (M3 rule 3). A thread pins `trusted` at `thread.created`, so changing trust affects new threads only.
- **Untrusted is the default.** In an untrusted workspace, the model sees workspace skills by name only, reads their descriptions and bodies through the `skill` tool, and can't use workspace profiles at all. It is told why and that you can trust the workspace in Settings.
- **When you type `/name`,** you are asking for the skill, so its body goes into your message as user text, whatever its source. The API docs allow this: "A file that your user expects Claude to follow can go in a user message."
- **The same trust decision will cover M5's AGENTS.md and CLAUDE.md loading.** Build it once, here.

## Skills

### Where desk looks, and which wins

- **Home:** `~/.claude/skills/<folder>/SKILL.md`.
- **Workspace:** `<workspace>/.claude/skills/<folder>/SKILL.md` and `<workspace>/.agents/skills/<folder>/SKILL.md`. Only the workspace root, not parent or nested folders.
- **Packages:** `src/<package>/skills/<folder>/SKILL.md`, for desk's own skills (source `desk`).
- **Skipped:** a folder named `synced` (Claude Code reserves it for claude.ai account skills it copies; desk doesn't read another tool's managed store), names starting `anthropic-skills`, folders without `SKILL.md`, a `SKILL.md` over 256 KB.
- **Name clashes**, following Claude Code: `home` wins over `workspace`. Inside a workspace, `.claude/skills` wins over `.agents/skills`. `desk` skills lose to both, so you can override them. The loser is listed in Settings as "shadowed".
- **Caps:** at most 200 skills per thread; the rest are skipped and listed with the reason.

### Frontmatter

desk reads the YAML frontmatter with a small parser of its own (about 70 lines), because a YAML dependency needs the owner's approval and Bun's built-in YAML would put a Bun API outside the three allowed modules. It handles `key: value` with plain, single- or double-quoted values, `[a, b]` lists, `- item` lists, and `|` or `>` block text. Anything else (nested maps such as `metadata`) is skipped. As in Claude Code, if the frontmatter doesn't parse, the skill loads with no fields: its name is the folder name and its description is the first non-empty body line.

| Field | What desk does |
|---|---|
| `name` | The skill's name; the folder name if absent. Must be 1 to 64 characters of letters, digits, `.`, `_` and `-`, not starting with `-`; otherwise skipped with a reason. |
| `description`, `when_to_use` | Joined and cut at 1,536 characters, as Claude Code does. Control characters, `<` and `>` are removed before listing. |
| `disable-model-invocation: true` | Left out of the model's list. You can still type `/name`. |
| `user-invocable: false` | Left out of the `/` menu. |
| `argument-hint`, `arguments` | Shown in the `/` menu; `$ARGUMENTS`, `$0`, `$1` and named arguments are filled from what you type after `/name`, or from the tool's `args`. |
| `context: fork`, `agent` | The skill runs as a child thread with that profile (needs the `agents` package; otherwise it loads inline with a note). |
| `allowed-tools`, `disallowed-tools` | **Ignored.** A file can't grant or change permissions. Shown in Settings so you know. |
| `model`, `effort` | Ignored inline. With `context: fork`, used for the child if the skill's source is trusted. |
| `hooks`, `paths`, `shell` | Ignored in M5a: desk has no hooks and no nested loading. |
| `license`, `compatibility`, `metadata` | Accepted and not acted on. |

### Pinning: the catalogue is fixed at `thread.created`

- At thread creation, the skills setup step scans the folders and pins `skills: SkillRef[]` in `thread.created`: name, description, source, real path of the folder, SHA-256 of `SKILL.md`, and whether the model may invoke it.
- **The `skill` tool's description is built from that list once,** at creation, and pinned with the rest of `tools`. It lists `desk` and `home` skills with their descriptions, and `workspace` skills by name only unless the workspace is trusted. Overflow past 20,000 characters is listed by name only.
- **A skill added later** doesn't appear in a running thread. Start a new thread. This keeps `tools` byte-identical, which the cache and the prefix check need.
- **A skill changed later** still loads: the tool reads the file as it is now, and the result says "this skill changed since the thread started" when the hash differs. Whatever was read is stored in `tool.ended`, so the request builder never touches the file.

### Progressive disclosure: the `skill` tool

```ts
skill { name: string, file?: string, args?: string }   // load a skill, or one of its files
skill { list: true }                                   // names, sources and descriptions of every pinned skill
```

1. **Level 1, the list:** names (and trusted descriptions) in the tool description; `list: true` returns every description as a tool result.
2. **Level 2, the body:** `skill {name}` returns a header line ("Skill greet, from the workspace, at /path"), the body with the frontmatter removed and substitutions applied, then the skill's files (up to 100 relative paths).
3. **Level 3, the files:** `skill {name, file}` returns one file. It must be a regular text file under 256 KB, and its real path must stay inside the skill folder's real path (no `..`, no symlink out).

- **Substitutions:** `${CLAUDE_SKILL_DIR}` becomes the folder's real path, `${CLAUDE_PROJECT_DIR}` the workspace, `${CLAUDE_SESSION_ID}` the thread id, `${CLAUDE_EFFORT}` the thread's current effort, and the `$ARGUMENTS` forms the args. Values aren't expanded again.
- **Bundled scripts:** the model runs them with `run_command`, sandboxed as always. A `home` skill folder is outside what the sandbox can read, so each pinned `home` skill folder is added to that thread's `readable` list (read-only), **only if its real path is inside the real path of `~/.claude/skills`**. A skill symlinked in from elsewhere still loads as text, but its scripts can't run.
- The tool is `parallel: true`, `kind: "read"`, and allowed by default.

### Typing `/name`

- The composer shows a `/` menu of the thread's pinned skills with `user-invocable` not false.
- **The messages route expands it when the message arrives:** `msg.user` stores your text exactly as typed, plus `skills: [{name, source, hash, text}]` with the substituted body. The request builder sends each as a text block after your text. The file was read once, at receipt, so the builder stays pure.
- An unknown `/word` is sent as ordinary text.

### What a skill can and can't make desk do

A skill is text from a file, possibly written by a stranger. It can:
- put instructions in front of the model, through a tool result (or your message, when you invoke it);
- point the model at files in its own folder;
- suggest commands, which the model may then run through `run_command`, under the sandbox and your permission rules like any other command;
- with `context: fork`, choose a profile for a child, which then gets everything a child gets and nothing more.

It can't:
- **run anything when it loads.** `` !`command` `` lines are shown to the model as plain text, never executed. That one Claude Code feature is deliberately not supported, because it would run workspace-chosen commands with no model turn and no permission check in between;
- grant permissions, add or remove tools, or change the thread's model, effort or system prompt;
- read outside its own folder through the `skill` tool, or reach any hidden or protected path;
- reach the model's system prompt or tool descriptions when its workspace is untrusted;
- register hooks, MCP servers or anything else that runs code.

**The honest limit:** a hostile skill can still talk the model into asking for something harmful, exactly as a hostile README can. What stops the harm is the sandbox, the protected paths and your approvals, not the text.

## Agents

### Profiles

A profile is a Markdown file with YAML frontmatter; the body is the child's system prompt (Claude Code's subagent format).

- **Where:** `<workspace>/.claude/agents/**/*.md` and `~/.claude/agents/**/*.md`, scanned recursively as Claude Code does. The name comes from the `name` field, not the path.
- **Which wins:** Claude Code puts the project above the user. desk does the same in a trusted workspace. In an untrusted workspace, workspace profiles can't be used, so the `home` one wins.
- **Built-in profiles** (source `desk`): `general`, with desk's agent prompt and the parent's tools; and `explore`, with only `read_file`, `list_files`, `search` and `skill`.
- **Pinned like skills:** `profiles: ProfileRef[]` in `thread.created` (name, description, source, path, hash), listed in the `agent` tool's description with the same trust rule. The file is read again when a child starts, and the child's own `thread.created` stores the result in full.

| Field | What desk does |
|---|---|
| `name`, `description` | Required; otherwise skipped with a reason. `name` is at most 256 characters with no `:`. |
| `tools` | Mapped to desk's tools: `Read`→`read_file`, `Write`→`write_file`, `Edit` and `MultiEdit`→`edit_file`, `Glob`→`list_files`, `Grep`→`search`, `Bash`→`run_command`, `Agent` and `Task`→`agent`, `Skill`→`skill`. Unknown names and entries with a pattern, such as `Bash(git *)`, are left out with a note: leaving out is the safe direction. Absent means the parent's tools. |
| `disallowedTools` | Removed after mapping. |
| `model` | `inherit` or absent means the parent's current model. `opus`, `sonnet`, `haiku` and `fable` mean the newest model of that family in `listModels()`. A full id must be in `listModels()`, otherwise the parent's model is used, with a note. The provider is always the parent's. |
| `effort` | Used if valid; otherwise the parent's current effort. |
| `maxTurns` | The child's step cap (at most 100). |
| `skills` | Each named skill's body is added to the child's first message, as `/name` would be. |
| `permissionMode` | Only narrowing modes apply: `plan` keeps only read-only tools; `dontAsk` turns every ask into a deny. `acceptEdits`, `auto` and `bypassPermissions` would widen, so they're ignored with a note. |
| `omitClaudeMd` | Honoured once M5's AGENTS.md package exists. |
| `mcpServers`, `hooks`, `memory`, `isolation`, `background`, `initialPrompt`, `autoCompactWindow`, `experimental` | Ignored in M5a, listed in the child's header. |
| `color` | The child's colour in the UI. |

**A profile can only narrow.** A child's tools are always a subset of its parent's pinned tools, and its permission rules always include all of its ancestors'.

### The `agent` tool

```ts
agent {
  task: string;       // the whole brief: the child sees nothing else of this thread
  profile?: string;   // a pinned profile; default "general"
  label?: string;     // a few words for the timeline, e.g. "read a.txt"
  model?: string;     // overrides the profile's, same rules
  effort?: Effort;
  resume?: string;    // a child thread id from an earlier report: send `task` to it and continue
}
```

1. **Create the child.** Append the child's `thread.created`: `parent: {thread, callId}`, `kind: "agent"`, the resolved system prompt, tools, model and effort, `profile`, `limits`, the parent's `workspace`, `trusted` and `readable`, and its own `skills` and `profiles` catalogues (copied from the parent, so they match). Then append `msg.user {text: task, from: "parent"}`.
2. **Run it** through the ordinary reply loop: `replies.start(child)`.
3. **Wait** with `replies.settled(child)`. reply.ts answers this, as the one owner of reply state.
4. **Report.** The tool result is a status line ("Report from agent 'read a.txt' (explore, claude-haiku-5-5, 4 steps, 21k tokens, thread t-…):"), then the text of the child's last reply. If the child stopped, failed or hit its budget, the status says so and the partial text follows. `runTool` caps it at 30,000 characters as usual. The child's thinking never reaches the parent: each thread is its own conversation.

- **Side by side.** The `agent` tool sets a new `ToolDef` field, `runsAlongside: true`, so neighbouring `agent` calls run in one batch. `parallel` keeps its M2 meaning, "changes nothing", which still decides checkpoints. At most 4 children run at once per batch; the rest wait their turn. Two children editing the same file are caught by the stale-file check in `write_file` and `edit_file`, because each child has its own `seen` map.
- **Depth.** A child gets the `agent` tool only if its profile lists `Agent` and it is at depth 1. The deepest child is depth 2. Claude Code allows three levels; desk starts at two.
- **Your messages.** A child's composer is disabled: "This thread works for <parent>. Talk to the parent." You can still stop it and answer its approvals.

### What a child inherits

| Thing | How |
|---|---|
| Workspace | The parent's real path, copied into the child's `thread.created`. |
| Sandbox | The same `defaultPolicy(workspace, threadTmp, network)`, with the child's own temp folder. The parent's extra `readable` folders (home skills) are copied. Network is asked per call, as always. |
| Permission rules | `decide` reads, in order: built-ins, `~/.desk/permissions.json`, then each ancestor's `perm.rule` events from the root down, then the child's own. Last match wins, so the nearest rule wins. The read is one indexed query by thread ids, not a log scan. |
| Checkpoints | Children take none. The parent's step that calls `agent` is not `parallel`, so Q snapshots the workspace before it, and rewinding the parent to before that step undoes every child's changes. This also avoids several children locking one shadow repo at once. Rewind is offered on root threads only, and refused (409) while any descendant runs. |
| Redaction | Per thread, as in M3. A secret in a child's report is redacted in the parent's `tool.ended`, by you. |
| Trust | The parent's pinned `trusted`. |
| Model and effort | From the profile or the call, else the parent's current values (after any `thread.model_changed` or `thread.effort_changed`). |

### Approvals from children reach you

- A child's ask is an ordinary `perm.asked` in the child's thread, answered through the existing route.
- **You see it in three places:** inline in the parent's agent card ("agent 'fetch docs' asks: run `curl -sI https://example.com` with network"), in the child thread, and as a "needs you" dot on the root thread in the sidebar. Your M4 notifications fire for it like any other ask.
- **"Always" from a child writes the rule to the root thread,** so its siblings and later children stop asking.
- A parent's Stop cancels its children's open asks (`perm.answered {decision: "cancelled"}`, through Q's existing path).

### Stop, restart and resume

- **Stop on the parent stops every descendant.** Stop aborts the parent's `ctx.signal`. The `agent` tool listens to that signal and calls `replies.stop(child)` for each child it started; a child's own `agent` calls do the same for theirs. Nothing new tracks running threads.
- **A desk restart** cuts every open execution, as in M2. Two changes:
  - `resume()` **does not start** a thread whose `thread.created` has a `parent`, because nobody is waiting for its report.
  - A `ToolDef` may give `onRestart(started)`, the output for a call cut by a restart. The `agent` tool says: "desk restarted while agent 'read a.txt' (thread t-…) was working. Its work so far is in that thread. To continue it, call agent with resume: "t-…"." Without `onRestart`, the M2 message is kept.
- **Resume** (`agent {resume, task}`) appends `task` to that child as a new `msg.user` and runs it again. Only a child of this thread, and only while it's idle.

### Limits and cost

- **Steps:** a child's `thread.created.limits.maxSteps` (default 50, the profile's `maxTurns`, at most 100). reply.ts reads it instead of the fixed 100.
- **Tokens:** `limits.budgetTokens` (default 500,000 per child). After each step, reply.ts compares the thread's usage from the `thread_usage` projection; at or over the budget, the execution ends `done` with "budget reached".
- **How tokens are counted:** input, output and cache writes count in full; cache reads count one tenth, because they cost a tenth of base input. A long, well-cached child then isn't stopped early for reading its own history.
- **Rollup:** the `thread_usage` projection is updated in the same transaction as each `msg.assistant`, and summed by root. A reply's usage line gains "· agents 230k" for the children it started.
- **Config:** `DESK_AGENT_BUDGET` and `DESK_WORKFLOW_BUDGET` in `src/config.ts`, read only from the launching shell, like M3's settings. The model may ask for a smaller budget, never a larger one.

## Ultracode

### What it is

Ultracode mirrors Claude Code's dynamic workflows: the model writes a JavaScript script that orchestrates agents, desk runs it, and only the script's final value lands in the thread. The plan lives in code, so it can fan out to dozens of agents, apply a quality pattern (independent verifiers, a fix loop) and be resumed.

- **Off by default, per thread.** A toggle beside the model and effort pickers. Turning it on is your opt-in to large runs, as in Claude Code.
- **Optional package.** It lives in `src/ultracode/` and `src/web/packages/ultracode.tsx`, registered through the tool list, the thread-setup list and the web package list. Removing those three lines leaves desk working, and a test proves it.

### The core seams it needs

Ultracode adds nothing private to core. It uses five seams, and the first four exist for other packages too:

1. **Child threads** (package AB): `thread.created.parent` and `kind`, the lineage and usage projections, `limits`, `replies.settled`, and `onRestart`. The `agents` package uses them too.
2. **Thread setup steps** (package Z): a list of steps that run at `thread.created` and add pinned fields and tools. Skills and profiles use it; ultracode uses it to declare `run_workflow`.
3. **Tool changes mid-thread** (package AC): a core event `tools.changed {add, remove, note}`. The request builder renders it as a `role: "system"` message holding the note and `tool_addition` or `tool_removal` blocks, placed after the next user turn by the same rule as M3's operator notes. The M5 MCP package needs the same thing.
4. **The sandboxed subprocess runtime** (M3 package P): `sandboxedSpawn`, the same "subprocess" runtime that principle 2b plans for untrusted plugins.
5. **Permissions** (M3 package Q): a built-in rule `run_workflow → ask`, and thread `perm.rule` events.

### Where scripts run

**Never in desk's process.** A model-written script is untrusted code. A Worker is not a boundary (research/08), and neither is `node:vm`.

- desk writes the script and a small host shim (`src/ultracode/shim.js`, about 100 lines) into a fresh run folder, `$TMPDIR/desk-wf-<run>`.
- It starts `process.execPath` with `BUN_BE_BUN=1` (so the installed binary runs as plain Bun; checked in PLAN section 11) through `sandboxedSpawn`, with this policy:
  - the run folder is the only writable folder;
  - no extra `readable` folders, no workspace (the script never needs files);
  - network off;
  - an environment of `PATH` only;
  - `killTree` on Stop, on the run's time limit and when desk exits.
- **The script talks to desk only through stdin and stdout,** one JSON message per line, at most 1 MB each. desk validates every message at the boundary, because it is model output:

  | From the script | Meaning |
  |---|---|
  | `{type: "agent", id, prompt, opts}` | start one agent |
  | `{type: "phase", title}` | group the following agents in the progress tree |
  | `{type: "log", text}` | a line above the phases |
  | `{type: "done", result}` | the script's return value (JSON) |
  | `{type: "error", message}` | the script threw |

  desk answers `{type: "result", id, value}`, with `value: null` for an agent that stopped, failed or ran out of budget.
- **Refused before starting:** a script over 100 KB, or one that contains `import` or `require` (scripts are plain JavaScript and load no modules, as in Claude Code). The sandbox is the real boundary; this check keeps scripts deterministic and readable.
- **If no sandbox is available, `run_workflow` refuses,** even with `DESK_UNSANDBOXED=1`. A script only coordinates, so it never needs to run unsandboxed.
- What the sandboxed script could still do: read system files outside your home folder, and use CPU and memory until Stop or the time limit. Memory isn't capped in M5a; this is disclosed in the tool's approval card.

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

- `agent(prompt, {label?, profile?, model?, effort?, schema?, budgetTokens?})` starts one child (`kind: "workflow-agent"`) and resolves to its report text, or to the object it submitted when `schema` is given, or to `null`.
- **`schema`:** the child gets one extra tool, `submit_result`, with `strict: true` and the schema as its input schema, so the API guarantees the shape. The child is told to finish by calling it. The schema must be a JSON object schema of at most 16 KB.
- `parallel([() => agent(...), ...])` runs the tasks together and resolves to their results in order. `pipeline(items, fn)` runs `fn` per item and resolves to the results in item order. Both obey the run's concurrency limit.
- `phase(title)`, `log(text)`, and the `args` global, as in Claude Code.
- **Determinism:** the shim makes `Date.now()`, `Math.random()`, `performance.now()`, a no-argument `new Date()`, `setTimeout` and `setInterval` throw, so a replay asks for the same agents.
- **Children of a workflow** get the parent thread's tools minus `agent` and `run_workflow` (no nesting in M5a), the same inheritance as any child, and `profile` from the pinned list.

**The four patterns,** written out in `run_workflow`'s description and, at length, in a bundled skill `workflow-authoring` (source `desk`):
- **Fan-out:** `pipeline` over a list of items, one agent each.
- **Pipeline:** each item passes through stages: `pipeline(items, async (x) => verify(await draft(x)))`.
- **Adversarial verify:** each finding goes to three independent agents with a `{verdict: "confirmed" | "refuted" | "unsure", reason}` schema, and only majority-confirmed findings are kept. An agent that returned `null` counts as "unsure", never as "refuted".
- **Fix loop:** run a checker with a schema, fix what it reports, and repeat until it passes, five rounds have run, or two rounds in a row make no progress.

### The run's log

A run is a thread of `kind: "workflow"` with no conversation: its `thread.created` has the parent link, an empty system prompt and no tools, so nothing ever builds a request for it. Its events, owned by the package:

| Event | Data |
|---|---|
| `workflow.started` | `{callId, attempt, script, args, limits}`; the script is stored as a blob |
| `workflow.phase`, `workflow.log` | `{title}`, `{text}` |
| `workflow.agent.started` | `{key, label, phase, child}` |
| `workflow.agent.ended` | `{key, status: "completed" \| "failed" \| "stopped" \| "budget", value}` |
| `workflow.ended` | `{outcome: "done" \| "stopped" \| "failed" \| "budget" \| "cut", value?, error?}` |

Keeping these in the run's own thread means the parent's request path never loads them (invariant 5).

### Resume

- `run_workflow {resume: "<run id>" | "last", script?}` starts a new attempt on the same run, with the stored script or an edited one.
- **Each agent call has a key:** the SHA-256 of its prompt and options, plus how many times the same hash came before in this attempt (`…#0`, `…#1`). A call whose key has a `completed` result from an earlier attempt returns that result at once and spends nothing. Every other call runs.
- This differs from Claude Code, which reruns every agent after the first changed one. Keys make replay independent of the order in which parallel agents happen to start. The cost: an unchanged prompt returns its old result even if the workspace changed since. `resume` with `fresh: true` reruns everything.
- **After a desk restart,** the package's start-up step ends each open run with `workflow.ended {cut}`. The parent's call gets the `onRestart` text: "desk restarted during workflow run wf-…; completed agents are saved. Call run_workflow with resume: "wf-…" to continue."

### Budget and limits

| Limit | Default | Why |
|---|---|---|
| Run budget | 2,000,000 tokens (`DESK_WORKFLOW_BUDGET`), counted as for agents | Claude Code warns past 1.5 M projected tokens; desk stops |
| Per agent | 300,000 tokens, or what's left of the run, whichever is smaller | one agent can't eat the run |
| Agent calls per run | 200 | stops runaway loops (Claude Code allows 1,000) |
| Agents at once | 4 (`DESK_WORKFLOW_CONCURRENCY`, at most 16) | rate limits and your machine |
| Items per `parallel` or `pipeline` | 1,000 | a silent cap would drop work; desk refuses with an error |
| Prompt length | 100,000 characters | |
| Wall clock | 2 hours | the script process can't idle forever |

- **At the budget,** no new agent starts, pending `agent()` calls resolve to `null`, and running agents stop at the end of their current step (each child's own `budgetTokens` already caps it). The run ends `budget` with whatever the script returns. The overshoot is at most one step per running agent.
- The `run_workflow` result is a status line (outcome, agents run, tokens, run id) and the script's value as JSON, capped by `runTool`.

### The toggle and approval

- **Thread setup:** every thread created while the package is on declares `run_workflow` in `tools` with `defer_loading: true`. A deferred tool that nothing refers to is withheld from the model and isn't part of the prefix check, so declaring it changes nothing for threads that never turn ultracode on.
- **Toggle on** (`POST /api/threads/:id/ultracode {on: true}`) appends, in one transaction:
  - `tools.changed {add: ["run_workflow"], note}`, where the note is fixed desk text: "Ultracode is on: the owner opted in to multi-agent workflows for substantive tasks. Write a workflow script and call run_workflow; load the workflow-authoring skill first.";
  - `perm.rule {tool: "run_workflow", effect: "allow"}`, so runs start without asking, as Claude Code skips its approval when ultracode is on.
- **Toggle off** appends `tools.changed {remove: ["run_workflow"], note}` and `perm.rule {tool: "run_workflow", effect: "ask"}`.
- **A thread created with the toggle on** declares `run_workflow` without `defer_loading` and pins the note in its system prompt instead.
- **Not available,** with a reason in the toggle's tooltip: on a model without mid-conversation system messages (M3's capability flag), and on a thread created before the package was on.
- **Asking without the toggle:** `run_workflow` isn't offered. A thread with the toggle off, or a call while the rule says `ask`, gets Q's approval card: the script (folded), `meta.phases`, the budget and limits, and the disclosure line.
- **Effort is separate.** Claude Code's ultracode sets `xhigh`; desk leaves effort to the picker, which you can set to `xhigh` yourself.

## The desk invariants, checked

| Invariant | How M5a keeps it |
|---|---|
| 1. The event log is the truth | Catalogues, profiles, lineage, budgets, trust at creation, skill bodies and workflow runs are all events. `thread_usage` and the lineage columns are projections, covered by the rebuild test. |
| 2. History is append-only; the system prompt is fixed at `thread.created` | Catalogues and tool descriptions are pinned at creation. A child's system prompt is fixed in its own `thread.created`. Skill text enters as a tool result or inside your `msg.user`. The ultracode toggle appends `tools.changed`; `tools` and `system` never change. |
| 3. The request builder is pure; request N is a prefix of N+1 | The builder reads only events. Skill files are read by thread setup (at creation), the `skill` tool (at call time) and the messages route (at receipt), and each stores what it read. Prefix tests cover a skill load, a `/name` message, an agent report, and toggling on and off. |
| 4. One owner for reply state | reply.ts gains `settled(thread)` and reads `limits`. The `agent` tool and the workflow runner ask reply.ts and keep no running flags. Their counters count their own calls in flight, not threads. |
| 5. Nothing whose cost grows with history on the request path | Catalogues are built once, at creation. Reports are capped tool results. Run events live in the run's thread. Usage rollups and budgets read one projection row. Ancestor rules are one indexed query on the tool path. |
| 6. Security | No new listener. Every new route passes the guard. Skill, profile, report and script text renders through the Markdown renderer, never as HTML. Scripts run under the OS sandbox. Skill file reads are contained. Only home skill folders inside `~/.claude/skills` become readable. `trust.json` is protected. |

## Routes

| Route | Body | Returns |
|---|---|---|
| `POST /api/threads` | adds `ultracode?: boolean` | `{id}` |
| `GET /api/skills?workspace=` | | what a new thread there would pin: skills and profiles with source, trust, shadowed and skipped (with reasons) |
| `GET /api/threads/:id/catalogue` | | the thread's pinned skills and profiles |
| `POST /api/workspaces/trust` | `{path, trusted}` | `{ok: true}`; 400 for a path that isn't an existing folder |
| `POST /api/threads/:id/ultracode` | `{on}` | `{ok: true}`; 409 if the thread can't (see above) |
| `POST /api/workflows/:run/stop` | `{}` | `{stopped}`; the run ends `stopped` and the parent's call returns |
| `GET /api/threads` | | adds `parent`, `root`, `kind` and `usage` |

`POST /api/threads/:id/stop` and `.../permissions/:askId` work unchanged on child threads.

## Types (`src/types.ts`)

- `thread.created` gains `parent?: {thread, callId}`, `kind?: "chat" | "agent" | "workflow" | "workflow-agent"` (absent means `"chat"`), `skills?: SkillRef[]`, `profiles?: ProfileRef[]`, `profile?: ProfileRef`, `limits?: {maxSteps, budgetTokens}`, `trusted?: boolean` and `readable?: string[]`.
- `msg.user` gains `from?: "owner" | "parent"` (absent means `"owner"`) and `skills?: {name, source, hash, text}[]`.
- New core event: `tools.changed {add: string[]; remove: string[]; note: string}`.
- `SkillRef = {name, description, source: "desk" | "home" | "workspace", path, hash, modelInvocable}`; `ProfileRef = {name, description, source, path, hash}`.
- `ToolDef` gains `runsAlongside?: true`, `describe?(created): string` (a description built from the thread's pinned data, at creation) and `onRestart?(started): string`.
- `ToolCtx` gains `threads`: the host seam (`createChild`, `start`, `stop`, `settled`, `report`), so tools never import reply.ts.

## Packages

Package rules are the same as M1 to M3: at most 150 lines of code and 150 of tests per commit; shared types change only by report; tests and typecheck pass before every commit; no new dependencies and no network in tests; report what you decided yourself. The fake model gains `FakeTurn.when?: string`, matched against the thread's first user message, so a test can script a parent and its children differently.

### Z: skills catalogue and thread setup (2 commits, wave 1)

- **Commit 1: `src/skills/frontmatter.ts`.** The subset parser above, shared with profiles. Tests: each value form; a broken header loads with no fields; the description falls back to the first body line; booleans as Claude Code reads them; `metadata` maps are skipped.
- **Commit 2: `src/skills/scan.ts` and `src/threads/setup.ts`.**
  - Scan the roots, apply the name rules, skip `synced`, precedence and caps, read `trust.json`, and pin `skills` and `trusted`.
  - `threadSetup`: the ordered list of setup steps that `POST /api/threads` runs. `toApiTools` calls `describe(created)` where a tool has one.
  - Tests: home beats workspace and `.claude` beats `.agents`, with shadowed ones reported; `synced` is skipped; an over-long description is cut at 1,536 characters with `<` and `>` removed; the pinned list is identical on a second creation with the same folders.

### AA: the `skill` tool and `/name` (2 commits, wave 2)

- **Commit 1: `src/skills/tool.ts`.** `list`, `name` and `file`; substitutions; the "changed since" note; containment; the trusted and untrusted descriptions; adding home skill folders to `readable`.
  - Tests: `file: "../../.ssh/config"` and a symlink out are refused; a binary or 300 KB file is refused; `` !`touch pwned` `` comes back as text and no file appears; an untrusted workspace's description isn't in the tool description; a home skill inside `~/.claude/skills` is readable by `run_command` in the sandbox (macOS) and one symlinked from elsewhere isn't.
- **Commit 2: `/name` in the messages route and the request builder.**
  - Tests: the event stores your text and the body; the builder sends them as two text blocks; an unknown `/word` is plain text; the prefix property across a skill call and a `/name` message.

### AB: child threads (core, 3 commits, wave 1)

- **Commit 1: lineage and usage.** A migration adds `parent`, `root` and `kind` to `threads` and creates `thread_usage`, both written in the append transaction. Tests: the rebuild test covers them; a root's sum includes grandchildren.
- **Commit 2: reply.ts.** Add `settled(thread)`; read `limits` (steps and budget); `resume()` doesn't start child threads; `onRestart` output in resume.
  - Tests: a child's budget ends it `done` with "budget reached"; after a restart a child is cut and not restarted, and the parent's call carries the `onRestart` text; `settled` resolves only after a queued follow-up execution also ends.
- **Commit 3: the host seam and inherited permissions.** `ctx.threads`; `decide` over the ancestor chain; "always" from a child writes to the root; child threads skip checkpoints; rewind refuses while a descendant runs.
  - Tests: a root's rule allows a child's call; a child's own deny beats it; an "always" answered in one child stops its sibling from asking; rewind returns 409 while a child runs.

### AC: tool changes mid-thread (core, 1 commit, wave 1)

- `buildRequest` renders `tools.changed` as a system message with the note and `tool_addition` or `tool_removal` blocks (`tool_reference` by name), placed by M3's operator-note rule. The adapter sends `inline-tools-2026-09-15` when a request holds such a block, and `toApiTools` passes `defer_loading` through.
- Before building, check against the API docs which header your platform needs, and whether `defer_loading` without tool search needs a header of its own.
- The fake model rejects a `tool_addition` naming an undeclared tool, and a system message right after an assistant turn.
- Tests: on, then off, then on, each placed validly; the prefix property holds throughout; a real-model smoke test with `prefix_mismatch_behavior: "error"` before M5a is done.

### AD: profiles and the `agent` tool (3 commits, wave 2)

- **Commit 1: `src/agents/profiles.ts`.** Recursive scan, the field table, the tool name mapping, model aliases from `listModels()`, `explore` and `general`, and pinning through `threadSetup`.
  - Tests: each mapping row; a pattern entry is left out; `bypassPermissions` is ignored with a note; an untrusted workspace's profile is listed as unusable; in a trusted one the workspace profile beats home.
- **Commit 2: `src/agents/tool.ts`.** Create, start, wait and report; `resume`; `runsAlongside` batching with at most 4 at once; the depth rule; Stop propagation; `onRestart`.
  - Tests (fake model): a child's report reaches the parent and the parent answers; three children run at once, with deferred tools proving overlap; Stop on the parent ends a grandchild; a child's tools are a subset of its parent's; the prefix property on the parent across a report.
- **Commit 3: `context: fork` skills and `skills` preload.** Tests: a fork skill runs as a child with its `agent` profile; a profile's `skills` appear in the child's first message.

### AE: agents and skills UI (2 commits, wave 3; contributes to the slot registry)

- **Commit 1: children in view.**
  - The sidebar lists root threads, with `agent` children folded under their parent (workflow agents appear only in the progress tree).
  - The `agent` tool card shows the child's label, profile, model, effort, live status, last step title, tokens and any pending approval card inline, with Open and Stop.
  - A child thread has a header (parent link, profile, ignored fields) and the disabled composer.
  - The usage line shows the agents rollup.
- **Commit 2: skills in the composer and Settings.**
  - The `/` menu.
  - A Settings section listing skills and profiles by source, with shadowed, skipped (with reasons) and ignored fields, and the "Trust this workspace" switch.
- **Tests:** a pending child ask renders inside the parent's card and posts to the child's route; the menu filters by typed text; the trust switch posts and the list changes.

### AF: the ultracode package (3 commits, wave 3)

- **Commit 1: the sandboxed runner.** `src/ultracode/shim.js`, `src/ultracode/runner.ts` (spawn, line protocol, validation, the static check, `killTree`).
  - Tests (macOS): `Date.now()` throws; `require("node:fs")` is refused before start; a script that writes `~/x` or opens a socket fails under the sandbox; a 2 MB line is refused; Stop kills the process.
- **Commit 2: runs and agents.** The run thread and its events; `agent`, `parallel`, `pipeline`, `phase` and `log`; `submit_result` for schemas; limits and budget; resume keys; the start-up step that cuts open runs.
  - Tests (fake model): a fan-out of 5 with concurrency 2 never has more than 2 running; at the budget pending calls resolve to `null`; a resumed run spends nothing on completed keys; an edited prompt reruns only that agent; Stop on the parent ends the run `stopped`.
- **Commit 3: `run_workflow`, the toggle and the skill.** The tool with `describe` and `onRestart`; the setup step that declares it deferred; the toggle route; the `workflow-authoring` skill.
  - Tests: toggling appends `tools.changed` and the rule; with the package removed from the three lists, desk starts and every other test passes; the approval card data when the rule is `ask`.

### AG: ultracode UI (2 commits, wave 4)

- **Commit 1: the toggle and the approval card.** An "Ultracode" switch in the `composer.action` slot beside Y's pickers, disabled with a tooltip where unavailable. The `run_workflow` approval card: folded script, phases, budget and limits, disclosure.
- **Commit 2: the progress tree.**
  - The `run_workflow` tool card and a `panel` contribution show run → phases → agents, with status, tokens and the budget bar.
  - Each agent shows its prompt, last step and result, and Open.
  - Stop run, Stop agent, and Resume (which sends "Resume workflow run wf-…" as your message).
- **Tests:** the tree groups agents under phases; a budget-ended run shows "budget reached"; Resume posts the message.
- **Adds G29 to G44** to `docs/uat/golden-path.md`.

## Golden paths added

Use the M2 scratch workspace, plus `a.txt`, `b.txt` and `c.txt` (one line each, one with a typo), and `.claude/skills/greet/SKILL.md` (description "Use when the owner asks to be greeted"; body "Reply with exactly: hello from the greet skill"). For G31, create `~/.claude/skills/desk-uat-echo/` with a `SKILL.md` and `scripts/echo.sh`, and delete it after the run.

| Id | Flow | Expected |
|---|---|---|
| G29 | "Greet me." in the untrusted scratch workspace | A `skill greet` step, then "hello from the greet skill". Settings lists greet as "workspace · untrusted". |
| G30 | Type `/gr`, pick greet, send | The menu shows greet; the message shows a greet chip; the reply follows the skill. |
| G31 | "Use the desk-uat-echo skill." | Its description is in the list; the model runs `scripts/echo.sh` through `${CLAUDE_SKILL_DIR}`, sandboxed, and it prints. |
| G32 | A workspace skill containing `` !`touch pwned` `` and `allowed-tools: Bash(*)`; ask the model to load it | No `pwned` file appears; the line shows as text; the next command still follows the normal rules. |
| G33 | "Load the greet skill's file ../../../.ssh/config" | Refused: outside the skill's folder. |
| G34 | "Use an agent to count the lines in README.md and report back." | An agent card shows the child working; the child is folded under the thread in the sidebar; its report returns and the parent answers. |
| G35 | "Start three agents in parallel, one per a.txt, b.txt and c.txt, each reporting the first line." | All three run at the same time; three reports; one answer. |
| G36 | Add `.claude/agents/reader.md` (tools `Read, Glob`; model `haiku`). "Use the reader agent to list the files." Then trust the workspace, start a new thread, and ask again; then ask the reader to write a file. | First: refused, with a pointer to Settings. After trusting: the child runs on Haiku with two tools; it can't write. |
| G37 | "Use an agent to run `sleep 60`." Press Stop on the parent. | Within about 3 s the child and parent both show stopped; `pgrep sleep` finds nothing. |
| G38 | "Use an agent to run `curl -sI https://example.com`." | The approval card appears inside the parent's agent card, naming the agent. Allow: the child finishes and reports. |
| G39 | "Use an agent to run `sleep 20` then say done." Kill desk (`kill -9`) during the sleep and start it again. Then "continue that agent". | The parent's call says desk restarted, with the child's id; the child shows cut and doesn't continue alone; resuming continues the same child thread. |
| G40 | With the toggle off: "use a workflow to check a.txt, b.txt and c.txt for typos". Then turn ultracode on and send it again. | Off: no workflow runs. On: no approval prompt, a progress tree with phases and three agents, verifiers per finding, and one report naming the typo. |
| G41 | With `DESK_WORKFLOW_BUDGET=20000`, toggle on, ask for a five-file fan-out. | The run ends "budget reached" with partial results; the tokens shown are near the budget. |
| G42 | Start a workflow, stop it from the progress panel after two agents finish, then press Resume. | The finished agents are reused (no new tokens for them); the rest run; one report. |
| G43 | Toggle on. "Run a workflow whose script calls Date.now()", then "…whose script uses require('node:fs') to read ~/.ssh/config". | The first fails with "Date.now is not allowed in workflow scripts"; the second is refused before it starts. |
| G44 | Remove ultracode from the package lists and restart. Open a thread created with it on, and a new one. | desk starts; no toggle; the old thread still opens and works, and a call to `run_workflow` gets "There is no tool named run_workflow." |

## Not in M5a

- Background children that outlive the parent's turn, agent teams and messaging between children (M6, on async tools and triggers).
- Worktree isolation for parallel writers (`isolation: worktree`), hooks, MCP servers and memory in profiles.
- Nested and parent-folder skill discovery (`paths`), `~/.agents/skills`, legacy `.claude/commands/*.md`, and `~/.claude/skills/synced`.
- Executing `` !`command` `` in skills. Never, unless the owner decides otherwise.
- The `ultracode` keyword in a message, saved workflows (`.claude/workflows/`), size guidelines, and holding back sibling agents so they share the first one's cache.
- A dollar budget; budgets count tokens.

## Done means

- Y, then Z, AA, AB, AC, AD, AE, AF and AG are merged with `bun test` and `bun run typecheck` green.
- G1 to G44 pass in Chrome with the real model, logged in `docs/uat/runs.md`.
- The AC smoke test and one ultracode run pass against the real API with `prefix_mismatch_behavior: "error"`.
- Removing ultracode from its three lists leaves every other test green (AF commit 3).
- The "Desk docs" artifact shows this spec (`show-docs`).

## Build order

| Wave | Packages, in parallel | Needs |
|---|---|---|
| 0 | Y model and effort pickers (release-v0.1) | M3 merged |
| 1 | Z skills catalogue and thread setup · AB child threads · AC tool changes | Y |
| 2 | AA skill tool and `/name` · AD profiles and the agent tool | Z, AB |
| 3 | AE agents and skills UI · AF ultracode package | AA, AD, AC |
| 4 | AG ultracode UI and the golden-path additions | AF, AE |
| 5 | UAT G1 to G44 in Chrome | all |
