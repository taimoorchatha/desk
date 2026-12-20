# Ultracode spec: workflows the model writes and desk runs

The owner (2026-12-18): "it would be nice to support ultracode... just like multiple subworkflows? it would be nice to figure out how to implement it on the UI." Issue #24: "An optional package on sub-agents: a workflow script (fan-out, pipeline, adversarial verify, fix) that the model writes and desk runs deterministically, with a progress tree in the UI, a token budget, and an opt-in toggle per thread. Not in the core, per docs/principles.md."

Goal: with **Ultracode** on in a chat, the model plans substantial work as a short script. The script starts many agents, in phases: understand, design, build, then check the work with agents that try to prove it wrong. desk runs the script in a sandbox, keeps every agent's result in the event log, and shows the run as one line in the chat that opens into phases and agents. A stopped or cut run resumes without paying again for agents that finished. A budget in tokens, and in dollars if you set one, ends the run before it costs more than you allowed.

The honest limits:
- **More agents cost more.** A review with 20 agents spends about 20 times one agent's tokens. The budget is the brake, not the agent count.
- **Agents share one folder.** Until #40 gives a writing agent its own worktree, agents that write coordinate through file claims and the stale-file check, as branches do today. Two agents can still make changes that conflict in meaning.
- **Resume reuses a finished agent's answer even if the files changed since.** `fresh: true` or `from: "<phase>"` reruns them (see "Resume").
- **On macOS the script's memory is watched, not capped.** The pool's watch stops it past its budget, up to one 2 s sample late.

Status: **spec only, nothing built.** It replaces the "Ultracode" section of `docs/spec/m5a.md` and its packages BG and BH. It keeps M5a's owner decisions 1, 3 and 4 (2026-12-15). It differs from M5a in one big way, changed on 2026-12-20 when child chats (`docs/spec/child-chats.md`, packages CCA to CCK and CCT, built on main) landed first: a workflow agent is a **hidden child chat** (`parent.by: "workflow"`), made by the children seam, and the run thread is a hidden child of the chat too. It does not need M5a's child threads (package BC, issue #23), which child chats replaced. Only `agent({profile})` waits for profiles (#23's BE), and `agent({isolation: "worktree"})` for #40. The sections below have been rewritten for child chats; child-chats.md, "Ultracode on child chats", is the list of what changed. Package letters run from **UC1** to **UC16**. Golden paths run from **G390** to **G409**: chatgpt.md holds G364 to G373, and the spec being written beside this one takes the range after that.

Read first: `docs/principles.md` and `CLAUDE.md`. Then:
- `docs/spec/m5a.md`, "Ultracode" and "Agents": the design this one updates;
- `docs/spec/child-chats.md`: child chats, which an agent is, `create` with `by: "workflow"`, budgets, restart and inherited permissions;
- `docs/spec/branches.md`: branches, subtasks, the tangent panel (an agent used to be a fresh branch);
- `docs/spec/chats.md`: peer mode, which never starts a run;
- `docs/spec/pool.md`: slots, the meter, Activity and the usage projection;
- `docs/spec/yolo.md` and `docs/spec/chatgpt.md`: the two settings that change who may run an agent.

Then, on main: `src/loop/reply.ts`, `calls.ts`, `resume.ts`, `src/children/` (`create.ts`, `budget.ts`, `report.ts`, `rules.ts`), `src/store/lineage.ts`, `src/sandbox/index.ts`, `src/store/usage.ts`, `src/store/events.ts` (`countedTokens`), `src/llm/prices.ts`, `src/llm/fake.ts`, `src/web/packages/tangents/` and `src/web/packages/activity/`.

## The idea in one picture

```
 owner's message, Ultracode on
   │
   ▼
 chat's model ── run_workflow {script, args} ──► desk: static check, then the script process
                                                    (sandboxed: no files, no network, no processes;
                                                     talks to desk only by JSON lines on stdin/stdout)
   script: phase("Find") → agent(...) ─────────────► run thread: workflow.agent.started {key}
           parallel([...]) / pipeline(items, a, b)        │
           budget.remaining()                             ▼
                                                    agent = a hidden child chat with a fresh context:
                                                    made by the children seam's create (by "workflow"),
                                                    run by reply.ts
                                                          │ last reply text, or JSON checked
                                                          ▼ against the schema
                                                    workflow.agent.ended {key, value}  (the journal)
   return value ◄──────────────────────────────────────────┘
   │
   ▼
 run_workflow's result: one status line + the value as JSON ──► the chat's model answers
```

## Words

- **Run:** one execution of one script, with its own thread of `kind: "workflow"`, a hidden child of the chat (`parent.by: "workflow"`), that holds the run's events. A run has one or more **attempts**; a resume is a new attempt.
- **Agent:** one `agent()` call that started a model. Its thread is a hidden child chat of the chat (`parent.by: "workflow"`, with `run: {thread, key}`).
- **Key:** what names an agent call across attempts: a hash of its prompt and options, plus how many earlier calls in this attempt had the same hash.
- **Journal:** the run thread's `workflow.agent.ended` events. Resume reads them.
- **Phase:** a title that groups the agents after it, for display only.
- **The card:** the run as it shows in the chat, one line until you open it.

## What changed since m5a.md

| m5a.md (2026-12-15) | Now | So this spec |
|---|---|---|
| A workflow agent is an M5a child thread (BC: `parent`, own prompt and tools) | Child chats (child-chats.md) replaced BC and are built. A model-started child copies the parent's `system` and `tools` byte for byte | Makes an agent a hidden child chat (`parent.by: "workflow"`). It reads the chat's prompt cache, as `after: null` did in the first draft of this spec. Profiles (BE) become `start_chat {profile}` later. |
| The toggle adds a deferred `run_workflow` through `tools.changed` (BD) | BD isn't built. OpenAI and ChatGPT chats have no deferred tools or mid-conversation tool changes. `msg.system` operator notes are built | Declares `run_workflow` in every new chat. The switch appends a `msg.system` note and a `perm.rule`. With Ultracode off, a call is refused. Works on every provider. |
| `submit_result`, a strict tool, for `schema` | Strict tools differ by provider, and adding a tool needs BD | The agent ends with JSON, and desk checks it against the schema itself, with up to two reminders. |
| Budgets in env variables (`DESK_WORKFLOW_BUDGET`) | Caps live in `permissions.json` `limits` (settled rule 3, `src/permissions/limits.ts`) | `limits.ultracode`. |
| Budgets count tokens only | The usage projection and per-model prices are built (QK2, QL) | Adds an optional dollar cap per run. |
| 4 agents at once | The pool's meter is built, and its slots and line come after v0.1 | 6 at once by default, at most 14. No new agent starts while the meter says strained. |
| `onRestart` and `settled` added to reply.ts | reply.ts is at 454 lines, near the 500-line limit | reply.ts doesn't change. The runner watches the bus for each agent's `execution.ended`. `onRestart` goes to `resume.ts`. |
| The authoring guide is a bundled skill | Skills (BA, BB) aren't built | `run_workflow {guide: true}` returns the guide as a tool result. |
| The progress tree, briefly | | "What you see", in detail. |

## Where the script runs

The script is model-written code, so it is untrusted. It may call the workflow API and nothing else: no files, no network, no processes, no clock, no randomness.

| Option | How it would work in Bun | Is it a boundary? | Cost | Verdict |
|---|---|---|---|---|
| A Worker with its globals deleted | `new Worker` with a preamble that deletes `Bun`, `fetch`, `require` and `process` | No. research/08 found ways back to them, and a Worker shares desk's process: a tight loop or a huge allocation hurts desk itself | none | no |
| `node:vm` or ShadowRealm | a context with only the API in it | No. Node's docs say `vm` is not a security mechanism, and it runs on desk's own thread | none | no |
| An interpreter | QuickJS compiled to WASM, inside a Worker, with a memory limit and an interrupt handler | Yes, if the WASM engine holds, and it is deterministic by construction | a new dependency (about 1 MB of WASM) and its asyncify build for `await agent()` | not now; open question 9 |
| **A separate sandboxed process** | `process.execPath` with `BUN_BE_BUN=1` and `--no-env-file`, through `sandboxedSpawn` with a new `scriptPolicy` | Yes: the OS sandbox desk already trusts for every command | a guard-rail change, about 40 ms to start, and no hard memory cap on macOS | **chosen** |

**Why the process.** It needs no new dependency. It uses the one boundary desk already relies on and tests (`src/sandbox/`), so there is one thing to audit, not two. A script that spins or allocates hurts only its own process, which `killTree` ends. And it is M5a's design, which the owner has seen.

**The policy** (`scriptPolicy(runFolder, execPath)` in `src/sandbox/`, a guard rail the owner approves):
- The run folder, `$TMPDIR/desk-wf-<run>-<attempt>`, is the workspace and the only writable folder. It's new for each attempt, so one attempt can't leave a `bunfig.toml` or `.env` for the next.
- `readable` holds only the real path of `process.execPath`, as one file, so the installed binary in `~/.local/bin` or the dev Bun in `~/.bun` can start while home stays denied.
- Network is off. Child processes are denied (`(deny process-fork)` on macOS, `--unshare-pid` on Linux).
- The environment is `PATH` and `BUN_BE_BUN=1` only.
- **stdin is a pipe.** Today `sandboxedSpawn` spawns with stdin ignored, so it gains `stdin: "pipe"` as an option (the same guard-rail change). The shim exits when stdin closes, so a `kill -9` of desk leaves nothing running.
- **Memory.** The script process is added to the pool's watch (`commandWatch`, QG1) with a 1 GB budget. On macOS the watch stops it past twice that while memory is low. On Linux, a cgroup caps it once QE2 is built.
- It runs under `nice -n 10`, as every command does (`launchArgv`).
- **No sandbox, no run.** `run_workflow` refuses even with `DESK_UNSANDBOXED=1`, because a script only coordinates and never needs to run unsandboxed.

**The line protocol.** One JSON message per line, each under 1 MB and 5 MB in all. desk keeps only the first and last 32 KB of stderr, as `run_command` does. desk checks every message with zod, because it is model output:

| From the script | Meaning |
|---|---|
| `{type: "agent", id, prompt, opts}` | start one agent |
| `{type: "phase", title}` | agents after this belong to this phase |
| `{type: "log", text}` | one line for the card |
| `{type: "budget"}` | ask for `{total, spent}` now |
| `{type: "done", value}` | the script returned, with a JSON value |
| `{type: "error", message}` | the script threw |

desk answers `{type: "result", id, value}`, `{type: "result", id, error}` or `{type: "budget", total, spent}`. An agent that stopped, failed, was skipped or ran out of budget resolves to `null`.

**Refused before it starts:** a script over 100 KB, or one that loads modules. A scanner of about 40 lines skips strings, comments and template text, then refuses `import(`, `import … from` and `require(` in what's left, so "check the import statements" in a prompt still passes. The check keeps scripts plain. It isn't the boundary: the sandbox is.

## The script API

The same names as Claude Code's Workflow tool, so a Claude Code script mostly runs unchanged:

```js
export const meta = { name: "Review", description: "Review the auth change", phases: ["Find", "Review", "Verify"] };

phase("Find");
const found = await agent("List the files the last commit changed under src/http/.", {
  label: "changed files",
  schema: { type: "object", required: ["files"], properties: { files: { type: "array", items: { type: "string" } } } },
});

phase("Review");
const reviews = await pipeline(
  found.files,
  (file) => agent(`Review ${file} for a missing guard check. Report each finding with a line number.`, { label: file }),
  (review, file) => agent(`Try to prove this finding wrong by reading ${file}:\n${review}`, { label: `verify ${file}`, phase: "Verify", effort: "high" }),
);
log(`${reviews.filter(Boolean).length} of ${found.files.length} files reviewed; ${budget.remaining()} tokens left`);
return reviews.filter(Boolean);
```

- **`agent(prompt, opts?)`** starts one agent and resolves to its last reply's text, or to the object it returned when `schema` is given, or to `null`. Options:
  - `label`: a few words for the card; the start of the prompt if absent;
  - `phase`: shows this agent under that phase instead of the current one;
  - `schema`: a JSON Schema for the result (see "Results with a schema");
  - `model`: a model of the chat's provider, from `listModels()`. An unknown one uses the chat's model, and the result's status line says so. The provider is always the chat's;
  - `effort`: one of the model's efforts;
  - `budgetTokens`: less than the per-agent cap, never more.
  - An invalid call rejects with an Error that names the problem, so the script sees it instead of a silent `null`.
- **`parallel(thunks)`** runs the functions together and resolves to their results in order, after all have ended (a barrier).
- **`pipeline(items, stage1, stage2, …)`** sends each item through the stages in turn, with no barrier between them: item 3 can be in stage 2 while item 7 is still in stage 1. A stage gets the previous stage's value, the item and its index. It resolves to the last stage's values in item order. A stage that returns `null` passes `null` on. Check the stage signature against Claude Code's reference before building UC2, and match it.
- **`phase(title)`**, **`log(text)`**, the **`args`** global, and **`meta`**, whose `name` titles the card and whose `phases` are shown before they start.
- **`budget`**: `total`, `spent()` and `remaining()`, in tokens counted as the run budget counts them. `spent()` includes earlier attempts.
- **Determinism.** As in Claude Code, `Date.now()`, `Math.random()` and a no-argument `new Date()` throw "… is not allowed in workflow scripts". So do `performance.now()`, `crypto.randomUUID()`, `crypto.getRandomValues()`, `process.hrtime` and `Bun.nanoseconds()`. `setTimeout` works, because waiting doesn't change which agents a script asks for.
- **How the shim runs the body.** It removes the `export` from `export const meta`, deletes `require` from the global scope, and wraps the rest in an async function that gets the API, so top-level `await` and `return` work.
- **Later:** `profile` (needs `start_chat {profile}`, child-chats.md "Later"), and `isolation: "worktree"` (needs #40).

## A workflow agent is a hidden child chat

desk already has a chat that works in the background with tools, reports and shows in a panel: a child chat. A workflow agent is the same thing with two differences: it keeps none of the chat's conversation, and it is hidden, because the card shows it.

**What one `agent()` call writes** (in one transaction, through the children seam's `create` with `by: "workflow"`, child-chats.md's `src/children/create.ts`):
1. In the agent's new thread, `thread.created` with:
   - `parent: {thread: <the chat>, by: "workflow", call: <the run_workflow call>, execution, depth, budget}`, where `budget` is `agentTokens`;
   - `run: {thread: <run thread>, key}`;
   - the chat's system prompt, tools, model and effort, copied byte for byte, as for any model-started child. There is no `branch` and no `forkPrefix`.
2. `thread.model_changed` or `thread.effort_changed`, if the call asked for a different model or effort.
3. `msg.user {text, from: {parent: {thread, call}}}`, whose text is the agent note, then the prompt. The note: "You are one agent in a workflow the chat's model wrote. You don't see the conversation. Do the task below and end with your result. Don't ask the owner questions; say what you'd need instead."
4. `replies.start(agent)`.

**What that gives, for free:**
- **The cache.** The agent's request is the chat's tools and system prompt, which are cached, plus one message. Fourteen agents read the same cached prefix.
- **The rules.** Permissions are inherited the way child-chats.md decision 5 says, not by `forkPrefix`: an owner rule or "Always" on the chat holds for the agent in the same folder. The agent uses the chat's model as it was when the run started.
- **The sandbox.** Each agent runs its commands in the chat's folder, with its own temp folder, under the same policy.
- **Coordination.** Each thread has its own `seen` map and file claims, so two agents writing one file are caught as two children are.
- **Rewind.** A rewind is refused while any chat of the family in that folder runs (the family is the `root`, branches.md), and agents are in the chat's family.
- **Fairness in the pool.** Agents are in the chat's family (`root`), so once QC's line is built, a run's heavy commands share the chat's one place in line.

**What is different from another child chat:**
- **Hidden.** Like `btw` threads, agent and run threads never appear in the sidebar or the tree (`childBy: "workflow"` is left out of the nesting). They show only in the card and in Activity.
- **No messages in.** The messages route returns 409 for them ("This agent works for a workflow. Talk to the chat."). The peer seam refuses them as targets, so only the runner writes to them.
- **Chat-only tools are refused.** The agent declares the chat's tools, for the cache, but a tool marked `chatOnly` returns "Workflow agents can't use <name>; it belongs to the chat." in `calls.ts`, without running. That covers `run_workflow` (no nesting), `start_chat` and `read_chat`, the peer tools, and `change_workspace`.
- **Exempt from `limits.children`.** Depth, per-chat and at-once limits don't count them (`agentsAtOnce` governs them), and they can't nest because `start_chat` is `chatOnly`. Their token cap is the child's own `parent.budget`, and child-chats.md's CCD watcher enforces it, so the runner only keeps the step cap and Skip.
- **No checkpoints.** The checkpoint function given to reply.ts skips `by: "workflow"` children. The chat's own step that called `run_workflow` isn't parallel, so a checkpoint is taken before it, and rewinding the chat to before it undoes every agent's changes. Fourteen agents never lock one shadow repo at once.
- **No restart.** After a desk restart, `resume()` doesn't start a `by: "workflow"` child or a `workflow` thread: nobody waits for its report, and the owner's own children carry on as any chat (child-chats.md, question 4).
- **Steps.** An agent stops after `agentSteps` model calls (default 50). The runner counts them from the bus and stops the agent, so reply.ts doesn't change.

**The result.** When the agent's execution ends, the runner reads its last `msg.assistant` text. Without a schema, that is the value. Stopped, failed, budget, step limit and skipped all resolve to `null`, with the reason in `workflow.agent.ended`.

**Approvals.** An agent's ask is an ordinary `perm.asked` in its thread, answered through the existing route. It shows on the agent's row and on the card, even when the card is closed (see "What you see"). "Always" from an agent writes the rule to the chat thread (`asks.ts` writes a `by: "workflow"` child's "Always" to its parent; a model-started child's own "Always" lands on the child), so later agents in this run and later runs stop asking, and the button says so: "Always for <chat title> and its agents". The chat's Stop cancels every open ask in the run.

**When profiles land:** `agent({profile})` makes a child with the profile's system prompt and tools (`start_chat {profile}`, child-chats.md "Later"). It doesn't share the chat's cache. Without `profile`, an agent stays a copy of the chat's `system` and `tools`.

### Results with a schema

- desk normalises the schema as m5a.md says: `additionalProperties: false` on every object, unsupported keywords moved into descriptions. It refuses `oneOf`, `not`, recursive or external `$ref`, a `required` key missing from `properties`, a non-object root, or a schema over 16 KB. A refusal rejects the `agent()` call with an Error.
- The schema goes into the agent's first message: "End your last reply with one JSON object that matches this schema, and nothing after it: …".
- desk takes the last JSON object in the reply and checks it with a small checker of the normalised subset (`src/ultracode/schema.ts`). If it doesn't parse or match, the runner appends `msg.user {from: {parent: {thread, call}}, text: "Your result didn't match the schema: <path> <problem>. Reply with only the JSON."}` and starts the agent again, at most twice. Then the value is `null`.
- Why not a strict `submit_result` tool, as m5a.md planned: it needs a tool the chat doesn't have (BD), and strict tools differ by provider. Text plus a check works the same on Anthropic, OpenAI and a ChatGPT plan. The cost is that the shape is checked, not guaranteed, so the agent may need a reminder.
- Enum values are compared without regard to case.

## The run's log

A run is a thread of `kind: "workflow"`, a hidden child of the chat (`parent.by: "workflow"`), which never replies. Keeping the run's events there means the chat's request path never loads them (invariant 5). Its events, owned by the package:

| Event | Data |
|---|---|
| `workflow.started` | `{callId, attempt, script, args, limits, meta}`; the script is stored as a blob |
| `workflow.phase` | `{title}` |
| `workflow.log` | `{text}` |
| `workflow.agent.started` | `{key, id, label, phase, agent, model, reused?: true}`; `agent` is the agent's thread |
| `workflow.agent.ended` | `{key, status: "completed" \| "failed" \| "stopped" \| "skipped" \| "budget" \| "steps", value, tokens, usd?}` |
| `workflow.ended` | `{outcome: "done" \| "stopped" \| "failed" \| "budget" \| "cut", value?, error?, tokens, usd?}` |

- **The journal is these events.** A `workflow.agent.ended` with `completed` is a cached result.
- **Live counts** (agents done, running, waiting) are folded from these events in the browser. Nothing else is stored for them.
- **Redaction.** The package registers its text fields with `redactFields`: `workflow.started` (`args`, and the script blob becomes "[redacted]"), `workflow.log` (`text`), `workflow.agent.ended` (`value`) and `workflow.ended` (`value`, `error`). A redacted key reruns on resume.

### Resume

- **`run_workflow {resume: "<run id>" | "last", script?, fresh?, from?}`** starts a new attempt on the same run, with the stored script or an edited one. Only a run of this chat thread; `"last"` means its newest.
- **Keys, not order.** A call whose key has a `completed` result in an earlier attempt returns that value at once, spends nothing, and shows as "reused". Every other call runs: failed, stopped, skipped and budget ones included, and a key whose value was redacted, or that ended before a `checkpoint.restored` in the chat (a rewind undid what it saw).
- **Why keys and not Claude Code's rule.** Claude Code replays up to the first changed or failed call. That needs the calls in a fixed order, but `pipeline` has no barrier, so stage 2 of item 1 can be issued before or after stage 1 of item 9, depending on which agent finishes first. Keys don't depend on that order. A prompt built from a changed result is itself changed, so everything downstream of a change reruns.
- **What keys miss:** an unchanged prompt whose answer depends on files that a rerun agent has since changed. So:
  - `from: "<phase>"` reruns every agent in that phase and the phases after it, which covers "I fixed the code, verify again";
  - `fresh: true` reruns everything.
- **A resume keeps its spend.** The run budget counts every attempt.

## Budgets

| Limit | Default | Where |
|---|---|---|
| Run tokens | 2,000,000 (M5a owner decision 4) | `limits.ultracode.runTokens` |
| Run dollars | none | `limits.ultracode.runUsd` |
| Per agent | 300,000 tokens, or what's left of the run, whichever is smaller | `limits.ultracode.agentTokens` |
| Agent steps | 50 | `limits.ultracode.agentSteps` |
| Agents per run | 200, counting reused, refused and `null` ones | `limits.ultracode.agentsPerRun` (at most 1,000, Claude Code's) |
| Items per `parallel` or `pipeline` | 1,000; more is an error, never a silent cut | fixed |
| `log` and `phase` lines | 500 per run, each cut at 4 KB | fixed |
| Wall clock | 2 hours | `limits.ultracode.minutes` |

- **How tokens count.** As YOLO's cap counts them, through `countedTokens` in `src/store/events.ts`: input, output and cache writes in full, cache reads at a tenth.
- **How dollars count.** Through `costOf(priceOf(provider, model), usage)` in `src/llm/prices.ts`, as Activity does. A model with no price has no dollar figure. With `runUsd` set and an unpriced model, the run refuses to start: "There's no price for <model>, so desk can't keep this run under $N."
- **Where the runner gets it.** It watches the bus for `msg.assistant` events in its agents' threads and adds each one's usage. On resume it reads the earlier attempts' spend once, from the `usage_daily` rows of the run's agent threads: one indexed query, off the request path.
- **Per agent.** When an agent's own spend passes its cap, the runner calls `replies.stop(agent)`. It overshoots by at most one step's output.
- **At the run budget,** no new agent starts, later `agent()` calls resolve to `null` at once (they still count toward the 200), and running agents are stopped. The run ends `budget` with whatever the script returns. At 200 calls, or past 500 log lines, desk ends the run, so a loop that retries `null` can't spin.
- **The model may ask for less** (`run_workflow {budgetTokens}`, `agent({budgetTokens})`), never more. Only you raise a limit (principle 6).
- **Your chat's own cache.** The chat's step waits for the whole run. If it takes longer than the cache's 5 minutes, the chat's next request writes its prefix again, at 1.25 times its input price. That's the chat's usage, not the run's.

## How many agents at once

- **6 at once per run by default** (`limits.ultracode.agentsAtOnce`, at most 14, Claude Code's number). Thinking doesn't load your machine (pool.md decision 1), so the cap is about rate limits and spend, and about agents' commands until the pool's line exists.
- **The meter holds new starts.** While the pool's meter says strained, the runner starts no new agent. Running ones go on. It starts again once the meter says busy or calm. This is the one thing that limits commands in v0.1, where nothing waits for a slot.
- **Rate limits.** When the rate-limit counter (QL) sees a 429 or 529 for the run's model, the runner halves its at-once count for 60 s, down to 1.
- **After v0.1,** each agent's heavy commands wait for a slot as any command does, and the chat's fair place in line covers all its agents.
- **Across runs.** Two chats each running a workflow have 6 each. There is no desk-wide agent cap; the budgets and the pool's line are the brakes.

## Stop, skip and restart

- **Stop the run.** The card's Stop, the chat's Stop, the time limit, a budget or cap end, a script error and a script that exits while agents run all take the same path, in order:
  1. stop every running agent with `replies.stop`;
  2. cancel their open asks;
  3. `killTree` the script;
  4. append `workflow.ended`.

  The chat's `run_workflow` call then returns at once: "Stopped. Workflow Review (run wf-…) ran 6 of 9 agents, 120k tokens. Finished agents are saved; call run_workflow with resume: "wf-…" to go on."
- **Skip one agent.** A running or waiting agent's ⋯ menu has Skip. It stops that agent, or never starts it, and resolves its `agent()` call to `null` with `workflow.agent.ended {skipped}`. The script carries on, so a skipped verifier counts as "unsure" in the patterns.
- **A desk restart** cuts every open execution, as today. The package's start-up step ends each open run with `workflow.ended {cut}`. Agent threads aren't restarted. The chat's open `run_workflow` call gets the tool's `onRestart` text instead of the generic one: "desk restarted during workflow run wf-…; finished agents are saved. Call run_workflow with resume: "wf-…" to continue."
- **Resume from the card.** A cut or stopped card has Resume, which sends "Resume workflow run wf-…" as your message, so the model calls `run_workflow {resume}` and the result lands as a tool result it can read.

## The switch

- **Off by default, per chat.** An "Ultracode" switch sits beside the model, effort and permission pickers (`composer.action`).
- **Declared in every new chat.** While the package is on, every new chat thread declares `run_workflow` in its pinned tools. That's about 450 tokens, read from cache after the first request. Declaring it always means the switch never changes `tools`, so it works on providers that have no mid-conversation tool changes. Turning the package off removes it from new chats; in old ones a call gets "There is no tool named run_workflow."
- **Switching on** (`POST /api/threads/:id/ultracode {on: true}`) appends, in one transaction:
  - `msg.system {text}`, with fixed desk text: "Ultracode is on: the owner opted in to multi-agent workflows for substantial tasks. For each substantial task, write a workflow script and call run_workflow without asking first. Call run_workflow with guide: true the first time.";
  - `perm.rule {tool: "run_workflow", effect: "allow"}`, so runs start without a card (M5a owner decision 1).
- **Switching off** appends `msg.system {text: "Ultracode is off. Don't call run_workflow."}` and `perm.rule {tool: "run_workflow", effect: "ask"}`.
- **The note reaches the model with your next message.** Operator notes go in as user text after the first user message stored after them (`request.ts`), so the switch never lands right after tool results.
- **The rule is the state.** Ultracode is on in a thread when the newest `perm.rule` for `run_workflow` in its view is `allow`. No new event is needed, and the UI and the tool read the same thing.
- **Why the call also checks.** `run_workflow` refuses when that rule isn't `allow`: "Ultracode is off in this chat. The owner can turn it on beside the model picker." So a model that remembers an old "on" can't start a run, and an owner's own `allow` rule written in `permissions.json` doesn't count, since only the thread's rule is read.
- **When the switch can be used** (otherwise greyed out, with the reason on hover, and the route returns 409):
  - only in a thread of kind `chat` (a branch is a chat; an agent or a side question isn't);
  - not while a reply runs, like the other pickers;
  - not in a ChatGPT-plan chat while "Let ChatGPT chats run in the background" is off (chatgpt.md): agents are steps desk takes on its own, so they are background use;
  - not when no sandbox is available.
- **The first time ever,** a dialog says what a run can cost (the budgets in force, in tokens and in dollars when priced), and what a script can still do in its sandbox. "Turn on" or Cancel. It isn't shown again.
- **Branches inherit it.** `msg.system` and `perm.rule` are inherited types, so a branch of an Ultracode chat is on too (branches.md already says so).
- **Effort is separate,** as in Claude Code's `/effort ultracode`. The switch doesn't change effort.

### How the main agent decides

`run_workflow`'s description carries the contract, as the API's orchestration-mode example does:
- Use it only when the newest Ultracode note says on. Then the owner's opt-in is standing: write a workflow for every substantial task without asking. Work alone on conversation, questions, and changes of a few lines.
- The default shape is four phases: **Understand** (agents read and report), **Design** (one or a few agents propose; a judge picks), **Build** (agents change files, one area each), **Verify** (agents try to prove the work wrong).
- Size it to the task: 3 to 8 agents for a small change, up to about 30 for a review or an audit, and say why in `meta.description`.
- Call `run_workflow {guide: true}` for the full guide. It returns the authoring guide as a tool result: the API, the limits, and the quality patterns:
  - **Adversarial verify, in batches:** each finding goes to 3 independent agents with a `{verdict: "confirmed" | "refuted" | "unsure", reason}` schema. Keep majority-confirmed findings. `null` counts as unsure, never refuted.
  - **Judge panel:** several drafts, then 3 judges that rank them blind; take the top-ranked.
  - **Loop until dry:** run a finder again over what's left until a round finds nothing new, at most 5 rounds, or 2 rounds in a row without progress.
  - **Completeness critic:** a last agent gets the task and the result and lists what was asked but not done; a short fix round follows.
- **The result goes back as one tool result:** a status line (outcome, agents, tokens, dollars when priced, run id), then the script's value as JSON, cut by `runTool`'s usual cap.

### Who can start a run

- **Only the owner's own turns.** In peer mode (`ctx.peer` set) `run_workflow` refuses: "Ultracode runs start only from the owner's own messages." (chats.md).
- **Never inside an agent** (`chatOnly`).
- **YOLO.** A run started in a YOLO chat runs its agents in the default mode: the agents ask as an ordinary chat would. YOLO isn't inherited by agents (open question 5).
- **A ChatGPT-plan chat** needs the background switch on, as above. The call refuses with the reason if it was turned off since.

## What you see

All of it is one UI package, `src/web/packages/ultracode/`, registered through the web package list. It renders text only, never model output as HTML. State colours always come with a word or a glyph, so the card reads in greyscale and in both themes, through the design kit's tokens.

### The card in the chat (`tool.renderer` for `run_workflow`)

Closed, it is one line in the timeline where the call is:

```
 ◐ Review · 6 of 9 agents done · 3 running · 120k tokens · $0.84                         ⋯
```

- **The glyph and the words say the state:** ◐ running, ✓ done, ■ stopped, ◇ budget reached, ✕ failed, ⏸ cut by restart.
- **Only what you need at a glance:** the workflow's name, agents done of agents started, running ones, tokens, and dollars when priced. Phase names, the budget and times wait until you open it.
- **What needs you is never hidden.** When an agent asks, the closed card grows a second line with the card itself, so you can answer without opening anything:

```
 ◐ Review · 6 of 9 agents done · 120k tokens · $0.84                                      ⋯
   ! "verify guard.ts" asks: run curl -sI https://example.com with network   [Allow] [Deny] [Always…]
```

- **⋯ on hover or focus:** Stop run (while running), Resume (when stopped or cut), Copy run id, Show script.
- Click the line, or Enter on it, to open it.

Open:

```
 ◐ Review · 6 of 9 agents done · 3 running · 120k tokens · $0.84                     Stop ⋯
   Review the auth change
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━──────────────  120k of 2M tokens · 6%

   ✓ Find                                                         1 agent · 8k · 12s
       ✓ changed files                                                        8k   12s
   ◐ Review                                               5 of 6 · 2 running · 94k
       ✓ src/http/guard.ts                                                   21k   48s
       ✓ src/http/routes.ts                                                  19k   41s
       ◐ src/http/threads.ts                                 step 4          12k   33s
       ◐ src/http/branches.ts                     haiku      step 2           6k   15s
       ○ src/http/live.ts                                    waiting
   ○ Verify
       3 reviews to verify
   log: 2 of 6 files reviewed; 1.88M tokens left
```

- **The header** is the closed line, the workflow's description, and the budget bar. The bar fills in the theme's accent, and turns amber past 80% with the words "80% of budget". With a dollar cap it shows dollars instead, since that's the cap that binds.
- **Phases** come from `meta.phases`, so phases not yet started show as ○ with nothing under them. Each shows its own count and tokens. A finished phase folds to its one line; click to open it.
- **An agent row** shows the state glyph, the label, then the step for a running agent, tokens and time. The model shows only when it differs from the chat's. The row's ⋯ (on hover or focus) has Skip (running or waiting), Open transcript and Copy result.
- **Reused agents** on a resume show "reused" in place of the time, and no tokens.
- **Log lines** show under the phases, the newest one only; "log (12)" opens them all.
- **More than 50 agents in a phase** show the first 20 running or needing you, then "and 34 done", which opens the rest. The tree never renders 1,000 rows at once.

### Reading an agent

- **Click a row** to open it in place, under the row: the result, as Markdown rendered as text, or the JSON for a schema'd agent, then the prompt, folded. A failed or `null` agent shows why: "stopped by the run's budget", "didn't match the schema after two reminders", "skipped by you".
- **Open transcript** opens the agent's thread in a pane, as a child chat's Open does. It shows "from the workflow" on its first message, every step and tool card, and a composer replaced by one line: "This agent works for workflow Review in <chat>. Talk to the chat." Its Stop works.
- **Esc** closes the open row; the arrow keys move between rows while the card has focus.

### The switch and the header

- **The switch** is a small toggle labelled "Ultracode", off by default. While on, the label is in the accent colour. Greyed out with the reason on hover when it can't be used.
- **`chat.header`** shows "Ultracode" as a quiet word only while it's on, like the YOLO badge, so a glance tells you which chats will fan out.

### The sidebar (`thread.mark`)

- While a run works, the chat's mark shows "◐ 6/9". When an agent needs you, the chat shows the existing "! needs you" mark, which wins over the count.
- Agent and run threads never appear in the sidebar or the tree.

### Activity

- **Chats.** A chat with a run shows "running workflow Review: 6 of 9" as its state. Its tokens and cost include its agents, since an agent is in the chat's family (child-chats.md's Activity roll-up, CCK). A sub-row per run gives agents, tokens and dollars, and opens the card.
- **The meter** is unchanged. When it holds new agent starts, the card's header says "Waiting: the machine is strained" in place of "3 running", so you see why nothing starts.

### Narrow screens and phones

- Under 640 px the card is full width and the agent rows drop the time column. Under 400 px they drop the model too, leaving glyph, label and tokens.
- ⋯ menus and the ask buttons are at least 44 px tall.
- An opened transcript is a full-screen sheet with Back.
- The ask line wraps under the closed card; its buttons never hide behind ⋯.

## Settings

```jsonc
// ~/.desk/permissions.json, the "limits" section. These are caps, so only you raise
// them, and Settings, Guard rails shows each one you loosened. Every field is optional.
{
  "limits": {
    "ultracode": {
      "runTokens": 2000000,
      "runUsd": 5,            // absent: no dollar cap
      "agentTokens": 300000,
      "agentSteps": 50,
      "agentsPerRun": 200,    // at most 1000
      "agentsAtOnce": 6,      // at most 14
      "minutes": 120
    }
  }
}
```

- **Read per run,** through `loadLimits`. A broken file falls back to the defaults.
- **Loosened** means any value above its default, or `runUsd` removed after you had set one. Guard rails lists it.

## Routes

All are under `/api`, so every one passes the Host, Origin and session guard. No route skips it.

| Route | Body | Returns |
|---|---|---|
| `POST /api/threads/:id/ultracode` | `{on: boolean}` | `{ok: true}`; 409 with the reason when the switch can't be used |
| `POST /api/workflows/:run/stop` | `{}` | `{stopped: true}`; the run's stop path runs and the chat's call returns |
| `POST /api/workflows/:run/agents/:key/skip` | `{}` | `{skipped: true}`; 409 when that agent already ended |
| `POST /api/threads/:id/messages` | | adds 409 for threads of kind `workflow` and for children with `parent.by: "workflow"` |

`POST /api/threads/:agent/stop` and `.../permissions/:askId` work unchanged on agent threads. Stop on an agent thread is the same as Skip.

## Types (`src/types.ts`)

- `thread.created.kind` gains `"workflow"` (the run thread). No `"workflow-agent"` kind and no `branch.how: "agent"`: an agent is a child with `parent.by: "workflow"`, which child chats already added to `ChildOf`. `thread.created` gains `run?: {thread: string; key: string}` on an agent.
- `msg.user.from: {parent: {thread, call}}` and `ToolDef.onRestart?(started, thread)` come from child chats' CCA; the text the runner writes is never an owner message and never `/name`-expanded.
- `ToolDef` gains `chatOnly?: true`. The run id in the `onRestart` text is `wf-<callId>`, or `input.resume`.
- The package's events, in "The run's log", are package events: stored and passed on untouched when the package is off.

## Cost and privacy

- **Tokens.** `run_workflow`'s description adds about 450 tokens to every new chat's pinned tools, cached after the first request. Each agent costs its own run, and reads the chat's cached tools and system prompt.
- **Money** is capped only when you set `runUsd`. The card and Activity show dollars whenever the model has a price.
- **Nothing leaves the machine** that doesn't already: agents call the chat's provider as the chat does. The script process has no network.
- **Scripts are stored** as blobs in the data folder, like any event, and are redactable.
- **The browser** receives every agent thread's events, as it does a child chat's. A 200-agent run adds that many threads to the page's store. O18's per-thread subscription would cut it; until then the card renders at most 70 rows at once.

## Core and guard-rail changes

The package lives in `src/ultracode/` and `src/web/packages/ultracode/`, registered through `builtinTools`, the routes list, the thread-setup step that declares the tool, and the web package list. Removing those four lines leaves desk working, and a test proves it. These changes outside the package are needed:

| File | Change | Kind | Why |
|---|---|---|---|
| `src/sandbox/index.ts`, `seatbelt.ts`, `bwrap.ts` | `scriptPolicy(runFolder, execPath)`: no network, no fork, `readable` only `execPath`; `sandboxedSpawn` takes `stdin: "pipe"` | **guard rail** (owner, `owner/` branch) | The script's boundary |
| `src/permissions/limits.ts` | `Limits` gains `ultracode`, with zod and the defaults | **guard rail** (owner) | Settled rule 3: caps live there |
| `src/permissions/guard-rails.ts` | Rows for loosened `ultracode` limits | **guard rail** (owner) | Guard rails shows what you loosened |
| `src/permissions/rules.ts` built-ins | `run_workflow → ask` as the backstop rule | **guard rail** (owner) | With the switch off, nothing allows a run |
| `src/types.ts` | The `"workflow"` kind, `run`, `chatOnly` (`from: {parent}` and `onRestart` are child chats') | core | Above |
| `src/loop/calls.ts` | Refuse a `chatOnly` tool outside a `chat` thread, without running it | core | Agents declare the chat's tools for the cache, but must not use some (`start_chat` and `read_chat` among them) |
| `src/loop/resume.ts` | Don't restart `workflow` threads or `by: "workflow"` children (a tool's `onRestart` text is child chats' CCE) | core | Nobody waits for a cut agent; the chat's call names the run |
| `src/peers/seam.ts`, `src/peers/tools.ts`, `src/workspace/change.ts` | Only `chat` threads are targets; the peer tools and `change_workspace` are `chatOnly` | core | Agents have no peers and can't move the chat |
| `src/http/routes.ts` (messages route) | 409 for the two new kinds | core | Only the runner writes to them |
| the checkpoint function in `src/serve.ts` | No checkpoint for `by: "workflow"` children | core wiring | The chat's step already took one |
| the sidebar's nesting (child chats' CCJ), `src/branches/tree.ts` | Hide `workflow` threads and `by: "workflow"` children, as `btw` is hidden | core | Agents show only in the card |
| `src/store/redact.ts` | `redactFields`, a list packages register their text fields in | core | A secret in an agent's value can be redacted |
| `src/loop/reply.ts` | **none** | | It's at 454 lines; the runner uses `start`, `stop` and the bus |
| CLAUDE.md, invariant 6 | **none**: no new route skips the guard, and no new listener | | |

## The desk invariants, checked

| Invariant | How it holds |
|---|---|
| 1. The log is the truth | A run is a thread of events, and each agent is a thread of events. The journal is `workflow.agent.ended`. The switch is a `perm.rule` and a `msg.system`. Live counts are folds of events. The script process and the runner's counters are in memory, and a restart ends the run as `cut`, as an execution is today. |
| 2. Append-only | Nothing earlier changes. Agents copy pinned settings, not history. The switch appends notes and rules; `tools` and `system` never change, because `run_workflow` is declared from the start. |
| 3. The pure builder | `request.ts` doesn't change. An agent's first request is a model-started child's: the chat's `system` and `tools` plus one message, which child chats' builder tests already cover. Prefix tests cover an agent, a schema reminder, and the switch on and off. |
| 4. One owner of reply state | reply.ts alone runs agents. The runner asks `isRunning`, calls `start` and `stop`, and learns an agent ended from its `execution.ended` on the bus. Its counts are its own calls in flight, not threads. |
| 5. Nothing growing with history on the request path | Run events live in the run's thread, which never builds a request. An agent's request is the cached prefix plus its own messages. Budgets add bus events; a resume reads the spend once, by index. |
| 6. Security | The script runs in the OS sandbox with no files, network or processes. Every new route is guarded and checks its body. Script lines are checked at the boundary. Agents can't message chats, move the chat, start runs or take owner powers. Peer messages never start a run. Text renders as text. Only you raise a cap. |

## Changes this spec asks of other specs

None of these is edited here. Each is made when its package is built.

| Spec | Change |
|---|---|
| m5a.md, "Ultracode", BG, BH | Replaced by this spec; the section keeps one paragraph pointing here. BE (profiles) becomes `start_chat {profile}`; `agent({profile})` in workflows waits for it. |
| m5a.md, "The three ideas side by side" | A workflow agent is a hidden child chat that copies the chat's `system` and `tools` until a profile is named. |
| chats.md, "Left to later packages" | `run_workflow`'s peer-mode refusal is UC8, not BG commit 4. |
| branches.md, "Not inherited" and the UI | `workflow` threads and `by: "workflow"` children are hidden like `btw`; a workflow child can't be branched (done, child chats' CCL). |
| chatgpt.md | Ultracode is background use: the switch needs "Let ChatGPT chats run in the background". |
| v0.1-plan.md | Ultracode in "Not in v0.1", with a pointer here. |

## Packages

Each commit holds at most 150 lines of code and 150 of tests, with `bun test` and `bun run typecheck` green. The sizes are estimates, to re-plan before each wave. Guard-rail commits go on `owner/` branches with the owner's yes. Nothing here needs profiles or #40 except the two rows marked later. Wave 1 needs child chats' CCA, CCC, CCD and CCE merged, which they are.

| Pkg | What | Files owned | Code / tests | Needs |
|---|---|---|---|---|
| UC1 | The guard rail: `scriptPolicy` and `stdin: "pipe"` (**owner**) | `src/sandbox/index.ts`, `seatbelt.ts`, `bwrap.ts`; `test/sandbox/script-policy.test.ts` | 50 / 90 | none |
| UC2 | The shim: the API inside the script process, the determinism bans, the line protocol's script side | `src/ultracode/shim.js`; `test/ultracode/shim.test.ts` | 130 / 140 | none |
| UC3 | The host side of the protocol: zod checks of every line, the size caps, stderr head and tail, the static module check | `src/ultracode/protocol.ts`, `scan.ts`; `test/ultracode/protocol.test.ts` | 120 / 130 | none |
| UC4 | The runner: spawn under `scriptPolicy`, wire the protocol, `killTree`, add the process to the pool's watch | `src/ultracode/runner.ts`; `test/ultracode/runner.test.ts` | 100 / 120 | UC1, UC2, UC3 |
| UC5 | Core seams (shrunk by child chats): `chatOnly` in `calls.ts` (and `start_chat`, `read_chat`, the peer tools and `change_workspace` marked `chatOnly`); for `by: "workflow"` children, the messages route's 409, the peer seam's target check, hidden in the tree and sidebar, and `asks.ts` writing an agent's "Always" to its parent | `src/types.ts`, `src/loop/calls.ts`, `src/loop/asks.ts`, `src/http/routes.ts`, `src/peers/seam.ts`, `tools.ts`, `src/workspace/change.ts`, `src/branches/tree.ts`; tests beside each | 40 / 100 | none |
| UC6 | Core seams: no restart for `workflow` threads or `by: "workflow"` children in `resume.ts` (`onRestart` itself is child chats' CCE), no checkpoint for agents, `redactFields` | `src/loop/resume.ts`, `src/serve.ts`, `src/store/redact.ts`; tests beside each | 50 / 90 | UC5 |
| UC7 | Agents: create a hidden child through the children seam (`by: "workflow"`, `budget` = `agentTokens`, enforced by child chats' CCD watcher), start it, wait on the bus, read the result, the step cap, skip | `src/ultracode/agents.ts`; `test/ultracode/agents.test.ts` | 110 / 130 | UC5 |
| UC8 | Schemas: normalise, refuse, the subset checker, the reminders | `src/ultracode/schema.ts`; `test/ultracode/schema.test.ts` | 130 / 150 | UC7 |
| UC9 | The run: the run thread (a hidden child, `kind: "workflow"`, `by: "workflow"`) and its events, the scheduler (at-once cap, the meter hold, the 429 back-off), keys and the journal | `src/ultracode/run.ts`, `keys.ts`; `test/ultracode/run.test.ts` | 150 / 150 | UC4, UC7 |
| UC10 | Budgets and ends: run tokens and dollars, the caps, the stop path, resume with `from` and `fresh`, the start-up step that cuts open runs (the per-agent stop is CCD's) | `src/ultracode/budget.ts`, `stop.ts`; `test/ultracode/budget.test.ts`, `stop.test.ts` | 140 / 150 | UC6, UC9 |
| UC11 | The limits section and its Guard rails rows, and the `run_workflow → ask` built-in (**owner**) | `src/permissions/limits.ts`, `guard-rails.ts`, `rules.ts`; tests beside each | 60 / 90 | none |
| UC12 | `run_workflow`: the tool, its description, `guide: true`, `onRestart`, the setup step that declares it, the switch route, the peer, ChatGPT and sandbox refusals, the package's registration | `src/ultracode/tool.ts`, `guide.ts`, `switch.ts`, `index.ts`; `test/ultracode/tool.test.ts`, `switch.test.ts` | 150 / 150 | UC10, UC11 |
| UC13 | UI: the switch, the first-time dialog, the header word, the sidebar mark | `src/web/packages/ultracode/switch.tsx`, `mark.tsx`, `index.ts`, `ultracode.css`; `test/web/ultracode-switch.test.tsx` | 120 / 110 | UC12 |
| UC14 | UI: the card, closed and open, phases, rows, the budget bar, asks on the card, Stop, Skip, Resume, reading an agent, narrow widths | `src/web/packages/ultracode/card.tsx`, `rows.tsx`, `fold.ts`; `test/web/ultracode-card.test.tsx` | 150 / 150 | UC13 |
| UC15 | Activity's run sub-row and state (the family roll-up is CCK's), and the meter's hold shown on the card | `src/pool/activity.ts` (one field), `src/web/packages/activity/sections.tsx`; tests | 60 / 70 | UC14 |
| UC16 | Docs and UAT: G390 to G409 into `docs/uat/golden-path.md` (child chats' G440 to G466 are in it already), the pointers in other specs, a real-model run logged in `runs.md`, `show-docs` | docs only | — | all above |
| later | `agent({profile})` as `start_chat {profile}` | `src/ultracode/agents.ts` | 60 / 80 | child chats' profiles (m5a BE) |
| later | `agent({isolation: "worktree"})`: the agent works in its own worktree and its value carries the diff | `src/ultracode/agents.ts` | 80 / 100 | #40 |

UC14 may run over 150 lines of code; if it does, `rows.tsx` and the reading view split into a commit of their own.

## Build order

| Wave | Packages | Needs |
|---|---|---|
| 1 | UC1 (owner), UC2, UC3, UC5, UC11 (owner), in parallel | v0.1 tagged; child chats CCA, CCC, CCD, CCE merged |
| 2 | UC4, UC6, UC7 | 1 |
| 3 | UC8, UC9 | 2 |
| 4 | UC10, then UC12 | 3 |
| 5 | UC13, then UC14, then UC15 | 4 |
| 6 | UC16: the golden paths on the fake model, then one real run | 5 |

## Test plan, on the fake model

Every test is offline. The fake model already takes a function of the request (`createFakeLlm((req) => FakeTurn)`), so no change to `fake.ts` is needed.

- **A scripted fake for agents** (`test/ultracode/fake-agents.ts`, test code): it reads the request's first user message and answers by matching the prompt, with canned results, `delayMs` to make agents overlap, a tool call to make an agent ask, and a failure to make one fail. The chat's turns are matched by their own text, so one fake serves the chat and its agents.
- **Pure parts without a process.** The scheduler, keys, budgets and the schema checker are tested as plain functions with a fake host, so most tests don't spawn anything.
- **The sandbox tests** spawn the real script process, on macOS and on Linux with bwrap, and skip with a reason elsewhere.
- **Tests by package:**
  - UC1: a script that writes `~/x`, opens a socket or spawns `sh` fails; the binary starts from a home-relative path; stdin closing ends the process.
  - UC2: `Date.now()`, `Math.random()`, `crypto.randomUUID()` and `performance.now()` throw with the message; `setTimeout` works; top-level `await` and `return` work; `pipeline` keeps item order with stages finishing out of order.
  - UC3: a 2 MB line is refused; `require("node:fs")` is refused before start; "check the import statements" in a prompt and `required` in a schema pass; a bad `agent` message is an error to the script, not to desk.
  - UC5: an agent's call to `send_to_chat`, `run_workflow`, `start_chat`, `read_chat` or `change_workspace` returns the refusal and runs nothing; a message to an agent thread gets 409; an agent isn't in `list_chats` or the tree; an agent's "Always" lands on the chat.
  - UC6: after a restart an agent child stays cut and isn't started; the chat's open call carries the `onRestart` text with `wf-<callId>`; a redacted `workflow.agent.ended` shows "[redacted]".
  - UC7: an agent's first request is the chat's tools and system prompt byte for byte, plus one message; an agent over its tokens (the child's budget) or steps is stopped and resolves `null`; a skipped agent resolves `null` and the script goes on.
  - UC8: Claude Code's example schema is normalised; `oneOf` rejects the call; an agent whose JSON doesn't match is reminded twice, then `null`; enum case is ignored.
  - UC9: a fan-out of 10 with 3 at once never has more than 3 running; a strained meter holds new starts and a calm one lets them go; a 429 halves the count; the same script twice gives the same keys; a resume reuses completed keys and spends nothing on them.
  - UC10: at the run budget later calls resolve `null` and the run ends `budget`; the 201st call ends the run; Stop leaves no agent running and no script process; `from: "Verify"` reruns that phase only; a run with `runUsd` and an unpriced model refuses.
  - UC11: a broken file falls back to the defaults; `agentsAtOnce: 20` is refused; a raised value shows as loosened.
  - UC12: switching appends the note and the rule; the switch gets 409 while a reply runs, in an agent thread, and in a ChatGPT chat with background off; a peer-started execution can't start a run; with the four registration lines removed, desk starts and every other test passes.
  - UC13 and UC14: the closed card shows done of started and tokens; an agent's ask shows on the closed card and posts to the agent's route; the open card groups agents under `meta.phases`; a budget-ended run says "budget reached"; Skip and Stop post; 200 agents render at most 70 rows.
  - The prefix property holds on the chat across a run's result, and on an agent across a schema reminder.

## Golden paths

Use the M2 scratch workspace with `a.txt`, `b.txt` and `c.txt`, one with a typo. The fake model runs G390 to G405 with the scripted agents (`DESK_LLM=fake` and the UAT script); G406 to G409 need a real model.

| Id | Pkg | Do | Expect |
|---|---|---|---|
| G390 | UC12, UC13 | Turn Ultracode on in a new chat. Confirm the dialog. Ask "check a.txt, b.txt and c.txt for typos". | The dialog shows the budgets. No approval card. A card "◐ Typos · 0 of 3 agents done" appears, fills to "✓ Typos · 3 of 3 agents done · N tokens", and the reply names the typo. |
| G391 | UC12 | With Ultracode off, ask for "a workflow to check the three files". | No run starts. The model says Ultracode is off and how to turn it on. |
| G392 | UC14 | During G390's run, open the card, then click a finished agent, then Open transcript. | Phases and rows with label, tokens and time. The result opens under the row as text. The transcript opens in a pane with "This agent works for workflow Typos…" in place of the composer. |
| G393 | UC14 | Ask for a run whose agent runs `curl -sI https://example.com`. Leave the card closed. | The closed card shows the ask on a second line with Allow, Deny and Always. Allow; the agent finishes. The chat shows "! needs you" in the sidebar while it waits. |
| G394 | UC10 | Start a 6-agent run. Press Stop on the card after two agents finish. | Within about 3 s the card says ■ stopped, `pgrep -f desk-wf` finds nothing, and the chat's call says 2 of 6 with the run id. |
| G395 | UC10 | After G394, press Resume. | The two finished agents show "reused" and spend nothing; the other four run; one answer. |
| G396 | UC7 | In a running run, Skip one waiting agent and one running agent. | Both show "skipped by you". The run goes on and ends ✓ with the rest. |
| G397 | UC10, UC11 | Set `runTokens` to 20,000 and ask for a 5-file fan-out. | The run ends "◇ budget reached" with partial results, and the bar shows near 20k. Guard rails lists the value only if raised above the default. |
| G398 | UC10 | Set `runUsd` to 0.01 on a priced model and run a fan-out. | It ends at the dollar cap; the bar shows dollars. With an unpriced model, the run refuses and says why. |
| G399 | UC6, UC10 | Start a run with slow agents. `kill -9` desk and start it again. | The card shows ⏸ cut by restart, no agent continues, the chat's call names the run, and Resume continues it, reusing the finished agents. |
| G400 | UC2, UC3 | Ask for a run whose script calls `Date.now()`, then one that does `require("node:fs")`. | The first fails with "Date.now is not allowed in workflow scripts". The second is refused before it starts. |
| G401 | UC1 | Ask for a run whose script reads `~/.ssh/config` with `Bun.file`, then one that calls `fetch`. | Both fail under the sandbox. Nothing is read, and no connection appears in `lsof -i -P`. |
| G402 | UC5 | Ask for a run whose agent is told to message another chat and to start a workflow. | Each call is refused as chat-only. The other chat receives nothing. |
| G403 | UC9 | Set `agentsAtOnce` to 2 and ask for an 8-agent fan-out. Hold memory outside desk until the meter says strained, then release it. | Never more than 2 running. While strained, the card says "Waiting: the machine is strained" and no agent starts; after release they go on. |
| G404 | UC12 | From chat B, message chat A (Ultracode on) to "run a workflow over the files". | A answers without starting a run, and its call says runs start only from the owner's messages. |
| G405 | UC12 | Remove ultracode's four registration lines and restart. Open a chat that had it on, and a new chat. | desk starts; no switch. The old chat opens and works; a call to `run_workflow` gets "There is no tool named run_workflow." |
| G406 | UC14 | Open the card at 375 px wide in both themes, with an ask pending. | Rows show glyph, label and tokens; the ask buttons are full size; each state reads in greyscale. |
| G407 | UC12 | On a ChatGPT-plan chat with background off, look at the switch. Turn background on, then run a 3-agent workflow. | Greyed out with the reason. After turning background on, the run works on the plan. |
| G408 | UC15 | Open Activity during a run. | The chat's state says "running workflow …: N of M"; its tokens include the agents; the run's sub-row opens the card. |
| G409 | UC16 | On a real Anthropic model, with Ultracode on, ask for a review of `src/http/guard.ts` with adversarial verify. | A Find, Review and Verify run with schema'd verdicts; the agents' requests show cache reads of the chat's prefix in Activity; one answer with only confirmed findings. |

## Done means

- UC1 to UC16 are merged one at a time with `bun test` and `bun run typecheck` green, and every commit within 150 lines of code and 150 of tests. The owner has applied UC1 and UC11 on `owner/` branches.
- G390 to G405 pass on the fake model, and G406 to G409 in Chrome on the installed binary, logged in `docs/uat/runs.md`.
- The changes listed above are made in the other specs, and `show-docs` has run.

## Owner's decisions (2026-12-18)

- **Approved with the spec's defaults**, including the guard-rail changes (`scriptPolicy`, the stdin option, `limits.ultracode`, the built-in `run_workflow` ask rule) and the core changes.
- **Child chats come first.** The owner made child chats a core feature (docs/spec/child-chats.md), built right after v0.1 and before Ultracode. So question 1 changes: a workflow agent is a hidden child chat, not a fresh branch. child-chats.md says which UC packages change, and this spec now says it throughout (2026-12-20).
- The adversarial review of this spec runs before UC1.

## Open questions, with recommendations

1. **Agents as fresh branches now, or wait for #23's child threads?** Answered (2026-12-18, rewritten 2026-12-20): child chats come first, so an agent is a hidden child chat that copies the chat's `system` and `tools`. It shares the chat's cache and reuses what child chats built. `profile` becomes `start_chat {profile}` later.
2. **Resume by keys, or Claude Code's "up to the first changed or failed call"?** Recommendation: keys, plus `from: "<phase>"` and `fresh`. Positional replay breaks on `pipeline`, whose order depends on which agent finishes first.
3. **How many agents at once by default?** Recommendation: 6, at most 14, held while the meter says strained. Raise it after real runs show the rate limits hold.
4. **A dollar cap by default?** Recommendation: none by default, as today, but the first-time dialog offers to set one, and the card always shows dollars when priced. The token cap (2 M) stays on.
5. **Does YOLO reach the agents?** Recommendation: no, not at first. Agents ask as a normal chat does, on the card. Since desk already allows writes and commands in the folder, the asks left are mostly network.
6. **ChatGPT plans.** Recommendation: a run counts as background use, so it needs the background switch on (chatgpt.md open question 2).
7. **Declare `run_workflow` in every new chat** (about 450 cached tokens each), rather than a deferred tool added through BD? Recommendation: declare it. It works on every provider, needs no BD, and keeps `tools` fixed.
8. **Agents per run: 200 or Claude Code's 1,000?** Recommendation: 200 by default, up to 1,000 by the owner. The budget is the real brake.
9. **QuickJS in WASM for the script, later?** It would give a hard memory cap and work where no OS sandbox exists, but needs a dependency. Recommendation: no, unless the watch's memory stop proves too late in practice.
10. **Should writing agents get their own worktree by default, once #40 exists?** Recommendation: yes for agents in a phase named Build or with `isolation: "worktree"`, and the result carries the diff for a merge agent; decide with #40.
11. **A setting to start every new chat with Ultracode on?** Recommendation: not now. The opt-in per chat is the consent.
12. **Ultracode is a second workflow-like feature after M5a decision 3 ("no general workflow engine").** Recommendation: unchanged. Runs are model-written, live only inside one tool call, and are never scheduled.

## Not in this spec

- Saved workflows (`.claude/workflows/`), and running a stored script by name.
- Scheduled or background runs that outlive the chat's turn.
- Agents talking to each other, nested runs, and agents starting agents.
- The `ultracode` keyword in a message (Claude Code's); the switch is the way in.
- Holding sibling agents back so they share a first agent's cache write.
- Profiles and worktrees (#40), beyond the two later rows.

## Review log

Not yet reviewed adversarially. A review against `docs/principles.md`, CLAUDE.md and the code on main should run before UC1 starts.
