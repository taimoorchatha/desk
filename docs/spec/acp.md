# Agents: a chat that runs on Kiro, Codex or Claude Agent over ACP

Status: **draft, 2026-12-18.** Nothing here is built. The owner approved trying it on 2026-12-18, after asking "and there is no way to do this with claude code?", "this is the agent acp?" and "so it's like a middle man?". This is providers.md's agent backends (row 3, `kiro`, and row 7, `claude-code` and `codex`), brought forward. It is built as packages ACA to ACJ. **Three of them need the owner's signed approval first:** ACB (a guard-rail edit to the sandbox), ACF (a core change to reply.ts) and ACI (doctor, a protected file). The rest touch no guard rail and can start now.

The research used official sources only, read on 2026-12-18: the ACP site and schema, kiro.dev, OpenAI's Codex docs and the ACP organisation's adapters, and Anthropic's own pages. Each fact below names its source; the list is at the end. GitHub issue #52 is the owner's notes from a working Kiro prototype built elsewhere (its branch isn't in this repo). Its measurements and fixes are used here as given.

**Read first:** `docs/principles.md` (principle 7, "Agent backends"), `CLAUDE.md`, `docs/spec/providers.md` (decision 3, rows 3 and 7, "What agent backends change in desk"), `docs/spec/chatgpt.md`, issue #52, `src/loop/reply.ts`, `src/loop/asks.ts`, `src/loop/calls.ts`, `src/loop/stream.ts`, `src/sandbox/index.ts`, `src/permissions/rules.ts`, `src/types.ts`.

## What the owner gets

- **Pick "Kiro", "Codex" or "Claude Agent" in the new-chat model picker.** That chat runs on the vendor's own agent program, signed in with the owner's own account, instead of desk's step loop.
- **desk stays the window:** the timeline, the event log, search, permission cards, the owner's rules, the sandbox and checkpoints. The agent does its own model calls, tools and history.
- **No key and no sign-in in desk.** Each agent uses the login the owner made in a terminal (`kiro-cli login`, `codex login`, `claude` then `/login`). desk never sees it.
- **Settings, Agents:** one row per agent found, with an on/off switch. Claude Agent is off until the owner turns it on, and says why.
- **desk's chat tools in an agent chat** (decision 12, issue #115): the agent can start chats under its chat, wait for them and read their replies, message the owner's other chats and keep notes in the owner's memories, through desk's own tools, as that chat and never as the owner. Settings, Agents has a "Give Kiro desk's chat tools" switch per agent, on by default.

## What ACP is (the facts)

ACP, the Agent Client Protocol, is a JSON-RPC protocol between an editor (the client) and a coding agent (a program the client starts). desk is the client.

- **Version 1 is stable,** with schema release `schema-v1.39.0` (2026-12-16). Version 2 is a preview since 2026-11-20. desk builds on v1 and sends `protocolVersion: 1` [A1, A2].
- **Transport:** the client starts the agent as a child process. JSON-RPC 2.0 messages go over stdin and stdout, one per line, with no newline inside a message. stdout carries only ACP; stderr may carry logs [A3].
- **`initialize`:** the client sends `protocolVersion`, `clientCapabilities` (`fs.readTextFile`, `fs.writeTextFile`, `terminal`, and newer optional ones) and `clientInfo`. The agent answers with its version, `agentCapabilities` (`loadSession`, `promptCapabilities`, `mcpCapabilities`, `auth`, `sessionCapabilities`), `authMethods` and `agentInfo`. Anything left out is unsupported. An agent that can't speak the version answers with one it can, and the client should close [A4].
- **Sign-in is the agent's own.** An `agent` auth method is run by the agent itself when the client calls `authenticate`; a `terminal` one asks the client to relaunch the agent in a terminal. Agents "MUST NOT put secrets" in any field. `auth/status`, if offered, answers `authenticated`, `unauthenticated`, `not_required` or `unknown`. A request while signed out fails with `-32000` [A5].
- **`session/new`** takes an absolute `cwd` and `mcpServers`, and returns a `sessionId` with optional modes and config options. **`session/load`** (with `loadSession`) replays the whole conversation as updates, then answers. **`session/resume`** (with `sessionCapabilities.resume`) reopens a session without replaying it [A6, A7].
- **`session/prompt`** sends content blocks (text always works) and ends with `stopReason`: `end_turn`, `max_tokens`, `max_turn_requests`, `refusal` or `cancelled`. It carries no usage [A8].
- **`session/update` notifications** stream the turn: `agent_message_chunk`, `agent_thought_chunk`, `user_message_chunk` (replays), `tool_call`, `tool_call_update`, `plan`, `available_commands_update`, `current_mode_update`, `config_option_update`, `session_info_update` and `usage_update` (`{used, size, cost?}`: the context's size, not tokens spent), plus capability-gated kinds (`subagent_update` and others) [A8, A9].
- **Tool calls** have `toolCallId` and `title`, and optionally `kind` (`read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `switch_mode`, `other`), `status` (`pending`, `in_progress`, `completed`, `failed`), `content` (`content`, `diff` with `path`, `oldText`, `newText`, `terminal`), `locations`, `rawInput` and `rawOutput`. An update replaces `content` whole [A9].
- **`session/request_permission`** names a tool call and offers options, each with `optionId`, `name` and `kind` (`allow_once`, `allow_always`, `reject_once`, `reject_always`). The client answers `{outcome: {outcome: "selected", optionId}}` or `{outcome: {outcome: "cancelled"}}`. "The agent owns any always decision" [A9].
- **`session/cancel`** is a notification. The client must answer every open permission request `cancelled`; the agent must end the prompt with `stopReason: "cancelled"`, not an error [A10].
- **Client file and terminal methods** (`fs/*`, `terminal/*`) are called only if the client advertised them [A11].
- **Modes and models.** `session/set_mode` still works but is deprecated for config options (`session/set_config_option`), whose categories include `mode` and `model`. `session/set_model` was removed on 2026-06-01 [A12].
- **Custom methods** start with `_` (Kiro's are `_kiro.dev/...`). An unknown custom request gets `-32601`; an unknown custom notification is ignored [A13, K1].
- **The ACP registry** lists Kiro, Codex (`@agentclientprotocol/codex-acp`) and Claude Agent (`@agentclientprotocol/claude-agent-acp`) among others [A14].

## How each agent is started (the facts)

| | Kiro | Codex | Claude Agent |
|---|---|---|---|
| Program | `kiro-cli acp`, Kiro's own CLI [K1] | `codex-acp`, the ACP organisation's adapter, which runs Codex's app server underneath. Codex has no ACP of its own yet (openai/codex#30052 is open) [C1, C2] | `claude-agent-acp`, the ACP organisation's adapter, built on Anthropic's Claude Agent SDK, which runs the Claude Code binary [L1, L2] |
| Arguments desk uses | `acp --agent-engine=v3 --workspace-trust=untrusted` (3.9.0 or later). Untrusted asks before writes and commands; reads don't ask [K1, #52] | none; `NO_BROWSER=1` hides the browser sign-in; `INITIAL_AGENT_MODE=read-only`, Codex's mode that asks before edits and commands (to confirm in the real test) [C1] | none; `CLAUDE_CODE_EXECUTABLE` names the owner's own `claude` (2.1.327 or later); the session's mode is set to `default`, which asks before edits and commands [L1] |
| Sign-in (the owner, in a terminal) | `kiro-cli login` [K2] | `codex login` (ChatGPT) [C3] | `claude`, then `/login` [L3] |
| Signed-in check that prints no secret | `kiro-cli whoami --format json` [K2] (desk reads one field, prints nothing it returns) | `codex login status` [C3] | `claude auth status --json`: exit 0 signed in, 1 not; `authMethod` [L3] |
| Version | `kiro-cli --version` [K2] | `codex-acp --version`, `codex --version` [C1] | `claude --version` [L3] |
| Its state | `~/.kiro` (`KIRO_HOME`): settings, agents, sessions; sign-in under `~/.local/share/kiro-cli` [K3, #52] | `~/.codex` (`CODEX_HOME`): `config.toml`, `auth.json` or the OS keyring, `log/`, history; sessions folder not documented [C3, C4] | `~/.claude` (`CLAUDE_CONFIG_DIR`): settings, `projects/<project>/<session>.jsonl`, `.credentials.json` on Linux, the Keychain on macOS; `~/.claude.json` [L4] |
| Session reload | `session/load` [K1] | `session/load` and resume (from its source) [C1] | `session/load` on v1 [L1] |

desk never runs `npx`: it would download and install a package. Each program must already be installed by the owner and found on `PATH` (or at a path the owner sets).

## What the vendors allow

- **Kiro.** Kiro documents `kiro-cli acp` for ACP clients [K1]. Its FAQ bans third-party harnesses outside its native interfaces, which is why desk runs Kiro's own program and never calls its API (providers.md, "Not built, and why"). Whether "ACP compatible IDEs" covers a non-IDE client like desk is the owner's admin's call (providers.md, open question).
- **Codex.** Codex's docs set no rule on other apps running the `codex` CLI the owner signed in to; they point automation at API keys [C3]. desk runs the owner's own Codex, unmodified, through the adapter the ACP organisation publishes, and never touches `auth.json`. This is the same route Zed uses [Z1].
- **Claude Agent.** Anthropic's words, quoted exactly:
  - "Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate Claude.ai credentials or session tokens — sign-in to a Claude account must complete through Anthropic's own flow." [L5]
  - "Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription" [L5]
  - "The Claude Code binary must not be modified." [L5]
  - "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK." [L5]
  - "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK." [L2]
  - Anthropic's support article says that "Claude Agent SDK, claude -p, and third-party app usage still draw from your subscription limits" (2026-06-15), and again on 2026-10-07 for the SDK and `claude -p` [L6].
  - Branding for SDK integrations: "Claude Agent" is preferred in menus; "Claude Code" or "Claude Code Agent" is not permitted [L2]. So desk's label is **Claude Agent**.
- **The 2026 background.** Anthropic acted against third-party tools that took Claude subscription OAuth tokens and called the API directly. OpenCode removed its Anthropic OAuth plugin after "anthropic legal requests" (merged 2026-03-19) [L7], and The Register reported Anthropic's clarified terms on 2026-02-20 [L8]. desk does the opposite: it runs the vendor's unmodified program, which signs in through the vendor's own flow, and **desk never reads, copies, stores or forwards any agent's credentials.**

**desk's position on Claude Agent:** the owner running their own unmodified Claude Code, signed in with their own plan, for their own work on their own machine, is the "end user signing in to the unmodified Claude Code binary" the terms leave alone, and desk offers no login, holds no token and routes nothing for anyone else [L5]. Offering it to anyone else would be "offering claude.ai login" for a product built on the Agent SDK, which needs Anthropic's approval first [L2], so the profile is off by default, personal-use only, and never on in a desk hosted for others.

## Decisions

### 1. One backend, three small profiles

New folder `src/agents/`, written as a package. Nothing outside it knows a vendor's name except the profile list.

| File | What it does |
|---|---|
| `acp/client.ts` | JSON-RPC 2.0 over a line stream. Sends requests and notifications; hands the agent's notifications and requests to the caller; answers an unknown request `-32601`. Skips a line that isn't JSON (Kiro logs to stdout too) and keeps the last few for errors. When the agent exits, every open request fails with "the agent exited". Pure apart from the two streams it's given. |
| `acp/updates.ts` | A pure function from one `session/update` to `{text}`, `{started}`, `{updated}`, `{ended}` or nothing (decision 3). |
| `process.ts` | Starts a profile's program through `sandboxedSpawn` with stdin piped (decision 5). Keeps the last 4 KB of stderr, so a crash can say why. |
| `sessions.ts` | One live process per chat: start, `initialize`, the sign-in check, then resume, load or new; idle stop; the cap on live processes; folder changes (decision 7). |
| `permission.ts` | Turns a `session/request_permission` into desk's ask, and desk's answer into the agent's option (decision 4). |
| `turn.ts` | Runs one turn: sends the owner's new messages, writes the events, answers permission requests, ends the execution. Exports `createAgentTurns`, which reply.ts calls (decision 2). |
| `profiles/{kiro,codex,claude}.ts` | One small object each (below). |
| `index.ts` | `builtinAgents`: the list of profiles, each with whether it is found and switched on. Read the way `builtinTools` is. |
| `doctor.ts` | The doctor lines (decision 10). |

A profile is data plus two small functions:

```ts
type AgentProfile = {
  id: string;            // "kiro", "codex", "claude-code": the chat's provider
  name: string;          // "Kiro", "Codex", "Claude Agent"
  program: string[];     // names to look for on PATH, in order
  argv(found: Found): string[];
  env(found: Found): Record<string, string>;   // added to allowedEnv() and TMPDIR
  readable: string[];    // home-relative, read-only
  writable: string[];    // home-relative, read-write
  askingMode?: { configId?: string; modeId: string };  // the agent's mode that asks
  commandOf(rawInput: unknown): string | undefined;    // the command line of an execute call
  beforeLoad?(sessionId: string): void;                // Kiro's lease fix
  status: string[];      // the signed-in check's argv
  signIn: string;        // what to tell the owner: "Run `kiro-cli login` in a terminal."
  personalOnly?: true;   // Claude Agent
};
```

`id` must not be an endpoint id. `endpointSchema` refuses an endpoint whose id is one of `builtinAgents`' ids, and agents' ids aren't endpoint kinds, so a chat's `provider` names exactly one of the two.

### 2. The one core change: reply.ts hands an agent chat's reply to the agent

reply.ts stays the one owner of reply state (invariant 4). The agent turn runs inside an execution reply.ts started, writes only through reply.ts's `append` and `endCalls`, asks through reply.ts's `asks`, and ends by returning the execution's end to `runAndRelease`, which records it. It never tracks whether a thread is running.

reply.ts is at **454 lines** today (providers.md's "442" is out of date) and the file limit is 500. This change makes it **452**: it adds 5 lines and moves 7 out.

```diff
-import { APIUserAbortError } from "@anthropic-ai/sdk";
 import type { Database } from "bun:sqlite";
+import { type AgentBackends, createAgentTurns } from "../agents/turn.ts";
@@
-import { DrainedError, type StreamDeps, streamWithRetries } from "./stream.ts";
+import { DrainedError, isAbortError, type StreamDeps, streamWithRetries } from "./stream.ts";
@@ export type ReplyDeps = {
   now?: () => number;
+  agents?: AgentBackends; // chats on an agent program (docs/spec/acp.md); builtinAgents by default
 };
@@
-// Stop aborts the model call: the fake model rejects with a DOMException
-// AbortError, the SDK with its own APIUserAbortError (#7).
-export function isAbortError(err: unknown): boolean {
-  if (err instanceof APIUserAbortError) return true;
-  return err instanceof Error && err.name === "AbortError";
-}
-
@@ createReplies, after `const contexts = ...`
+  // A chat on an agent program runs its reply there, through this file's writer and asks.
+  const agentTurns = createAgentTurns({ agents: deps.agents, db: deps.db, bus: deps.bus, append, endCalls, asks, checkpoint: deps.checkpoint });
@@ run(), right after `const data = created.data as EventData["thread.created"];`
+    if (agentTurns.handles(data)) return draining ? DRAINED : agentTurns.run(thread, reply, data);
```

- **`isAbortError` moves to `src/loop/stream.ts`,** where the aborted calls are made, as a pure move with its comment. Nothing outside reply.ts imports it today.
- **`stream.ts` also exports `liveText(bus, thread, reply, delta)`,** the batching it already does for model text (about 8 lines), so an agent's text streams exactly as a model's does and `snapshots()` keeps working.
- **Where the line sits:** after `execution.started`, the yield, the Stop check and `needsReply`, all of which an agent chat needs too; before the tools, peers, YOLO and the step loop, none of which it uses. A drain that began before the line returns `DRAINED`, as the loop's first line would.
- **Everything else is unchanged:** `runAndRelease` ends open calls on Stop or failure, records the end and settles; `stop`, `drain`, `resume`, `hold` and `snapshots` work as they are.

**Why a tool event from an agent never confuses the loop.** An agent's `msg.assistant` holds only text blocks, never a `tool_use`. `conversationOrder` places a `tool.ended` only after a reply whose content holds the matching call (`resultsOf`), so an agent's tool events never enter the order, and `needsReply` reads the order unchanged: the last item is the owner's message (needs a reply) or the agent's text (doesn't).

**The new event type** (additive, in `src/types.ts`):

```ts
// A chat on an agent program: the session the agent keeps its history in. Written
// when the agent makes one; the newest is the one desk reloads. cwd is the folder it was made in.
"agent.session": { agent: string; sessionId: string; cwd: string };
```

**Invariants, one by one:**
1. **The log is the truth.** Every text run, tool call, ask, answer, checkpoint and session id is an event through `append`. The agent's own history is the agent's, as #52 and principle 7 say; desk's log is a faithful record of what desk saw.
2. **Append-only.** `thread.created` for an agent chat pins what any new chat pins, desk's system prompt and tools (as built: `POST /api/threads` and the import continuation pin them for every chat, not the `system: ""` and `tools: []` first planned here). The agent reads neither, but for desk's chat tools among the pinned ones (decision 12). Nothing is edited later. A `msg.assistant` stores the agent's text exactly as its chunks arrived, joined, with `provider` set to the agent's id, `model` to the agent's id, `stopReason` from the prompt's answer and zero usage.
3. **The request builder is pure.** It never runs for an agent chat. Anthropic request bytes don't change: no Anthropic or Responses path is edited, and `test/llm/request-bytes.test.ts` passes untouched.
4. **One owner of reply state.** Above.
5. **Nothing that grows with history on the request path.** A turn sends only the messages after the agent's last reply, found from the end of the thread's cached view. A session reload's replay is read and dropped by the agent's process, not stored or walked by desk.

### 3. From ACP to desk's events

| From the agent | desk writes |
|---|---|
| `agent_message_chunk` (text) | `live.text` frames while it streams; then one `msg.assistant` for each run of text between tool calls, so the timeline keeps the order. Its `parent` is the conversation's last item. |
| `tool_call` | `tool.started {executionId, callId: toolCallId, name: <agent>:<kind>, title, kind, input: rawInput}`. ACP's kinds fold into desk's five: `delete`, `move` → `edit`; `fetch`, `think`, `switch_mode` → `other`. Text in flight is written as its `msg.assistant` first. |
| `tool_call_update` with `completed` or `failed` | `tool.ended` through `endCalls`, `completed` or `error`. Output: the text content, then each diff as `path` and its new text, then `rawOutput` as text, capped as desk caps tool output. A diff with `oldText` also sets `display: {type: "diff", ...}`. |
| `tool_call_update` with any other status | kept in memory (title, input, locations) for the permission card; nothing written |
| `session/request_permission` | decision 4 |
| `session/new`'s id | `agent.session` |
| The prompt's answer | the execution's end (below) |
| `agent_thought_chunk`, `plan`, `available_commands_update`, `current_mode_update`, `config_option_update`, `session_info_update`, `usage_update`, `user_message_chunk`, any `_` method, any kind desk doesn't know | dropped. Unknown requests get `-32601`. |

**How the turn ends:**

| Prompt answer | `execution.ended` |
|---|---|
| `end_turn` | `done` |
| `max_tokens`, `max_turn_requests`, `refusal` | `done`, error "Kiro stopped: it hit its token limit" (or turn limit, or refused) |
| `cancelled` after Stop | `stopped` |
| `cancelled` without Stop | `failed`, "Kiro cancelled the turn" |
| a JSON-RPC error | `failed`, "Kiro: <message>", as plain text, at most 500 characters |
| `-32000` (signed out) | `failed`, "Kiro isn't signed in. Run `kiro-cli login` in a terminal, then send again." |
| the process exits | `failed`, "Kiro exited (code 1): <last line of stderr>" |

A turn that fails before any text writes no reply, so the owner's message stays unanswered and the next send includes it. `runAndRelease` already starts no new execution after a failure unless a new message arrived, so a broken agent can't loop.

**What the agent is sent.** Each turn sends one `session/prompt` with a text block for each `msg.user` after the chat's last `msg.assistant`, in order, and each shown `msg.system` among them (such as a rewind's note), as desk sends those to a model. Text only: `msg.user` holds text, and every agent must take text blocks [A4].

### 4. Permission: the agent asks, desk's rules and cards answer

The agent's ask goes through desk's own `asks.mayRun`, so the owner's rules, the thread's "always" rules, deny rules, the risk check and the card are the same code as for desk's tools. desk maps the request to one of its own tools only when it is sure what the call does:

| The agent's call | Checked as | So by default |
|---|---|---|
| `execute`, and the profile's `commandOf` finds the command line | `run_command {command, network: true}`. An agent's commands always have the network (decision 5), so desk says so. | asks: `run_command`'s network row asks. An owner's `curl*` deny refuses it. |
| `edit`, `delete` or `move` with exactly one location inside the chat's folder | `edit_file {path}` | allowed without a card, as desk's own edits are: the sandbox fences it and the turn's checkpoint undoes it. The owner's ask rule on `edit_file` makes it ask. |
| `read` or `search` with one location inside the folder | `read_file {path}` | allowed |
| anything else: no location, several, outside the folder, a command desk can't find, `fetch`, `other` | not mapped: asked directly (`askForTool`), with the agent's title as the summary, allowed once only | asks, every time |

- **The answer goes back as the agent's `allow_once` or `reject_once` option,** found by `kind`, never by name. desk never picks an `allow_always` or `reject_always` option. "Always" lives in desk's rules (a `perm.rule` on the thread), where the owner sees and can undo it; the agent never learns it, so desk answers each later request itself.
- **A request desk can't answer safely:** no `allow_once` option among the options gets `reject_once` (or `cancelled` if there's no reject either), and the card's call ends "Kiro offered only 'always', which desk doesn't give." A request with no `toolCall` or no options gets `-32602` and nothing is shown.
- **The card shows the call's input,** from the stored `tool_call` when the request leaves it out (#52's "empty permission card").
- **A deny** ends the call at once with "The owner denied this." through `endCalls`. The agent's later `failed` update for that call is dropped, since `endCalls` writes each call's result once.
- **Stop or a drain** answers every open request `cancelled` (asks already does this), then the turn sends `session/cancel`.
- **The agent's own asking mode is the strictest one it has** (the profile's `askingMode`, set once after the session opens). So the agent asks desk before writes and commands, and desk decides. What an agent runs without asking (Kiro's reads, a command Codex counts as safe) is still logged as tool events and still fenced by the sandbox.
- **YOLO in agent chats caps turns.** ACP's `usage_update` reports the context's size, not tokens spent, so an agent chat's YOLO session counts turns, `yolo.capTurns` (default 200; yolo.md, "The spending cap"). Under YOLO, a mapped call goes through `mayRun` as above. An unmapped one runs unasked in YOLO + network only, unless an owner deny rule matches its name (denied, "A permission rule refused this.") or a `yolo.alwaysAsk` row does (asked, once) (`asks.unmappedUnderYolo`). An `execute` call whose command desk can't read still asks while `yolo.riskCheck` is on, as an unreadable `run_command` does.
- **"<agent> runs its tools without asking"**, a switch per agent (`agents.<id>.trustTools` in settings.json, Settings → Agents, shown for an agent that is on). It's the owner's blanket choice: desk answers every one of that agent's asks `allow_once` without rules, cards, the risk check or the cap. Calls still show in the chat, run as desk's do, and the turn's checkpoint undoes edits. An agent ask card says where the switch is, and while it is on, Settings → Guard rails lists it as loosened, so the badge on every page shows it. (The owner asked for both, switchable, on 2026-12-22.)
- **Peer mode never applies:** agent chats take no messages from other chats (decision 8), so every agent execution is the owner's own.

### 5. The sandbox: the narrowest folders that let each agent start and keep its session

Each agent process runs through `sandboxedSpawn`, so it and **every command and file write it makes** are inside desk's sandbox (seatbelt or bwrap). The policy is `defaultPolicy(chat folder, chat temp folder, network: true)` plus the profile's folders:

| | Readable (read-only) | Writable |
|---|---|---|
| All | the program's install folder (the real path of what was found, and its version folder for Kiro) | the chat's folder; the chat's temp folder (also `TMPDIR`) |
| Kiro [#52, K3] | `~/.kiro` | `~/.local/share/kiro-cli` (sign-in, refreshed tokens); `~/.kiro/{sessions, session-index, session-leases, logs, enterprise-management, cloud-cache, identities}`. Logs go to `$TMPDIR/kiro-log`. |
| Codex [C3, C4] | `~/.codex` | first guess: `~/.codex/{sessions, log}`; the real test (ACJ) finds the exact list |
| Claude Agent [L4] | `~/.claude`, `~/.claude.json` | first guess: `~/.claude/{projects, todos, shell-snapshots, statsig}`; the real test finds the exact list |

- **Each agent's config stays read-only:** Kiro's agents, hooks, steering, skills and settings; Codex's `config.toml`; Claude's `settings.json`, skills, agents, hooks and `CLAUDE.md`. Otherwise a chat could change what every later session of that agent runs, inside desk or out.
- **How a list is found.** #52 found Kiro's: with all of `~/.kiro` read-only, Kiro stalled 15 s at start (19 s to ready); with the list above it was ready in about 4 s. Codex's and Claude's lists are found the same way in the real test: start with the guess, read the sandbox's denials (`log show --predicate 'sender == "Sandbox"'` on macOS), add the fewest folders. A folder joins a profile only in a reviewed commit, and the owner sees the list in this spec.
- **Two files need a decision,** because the sandbox grants folders, and a file written by rename needs its folder writable:
  - Codex refreshes a ChatGPT sign-in into `~/.codex/auth.json`, and Claude Code on Linux into `~/.claude/.credentials.json`. With the folder read-only, a refresh inside desk can't be saved. On macOS, Claude Code keeps its login in the Keychain, which the sandbox already reaches (`mach-lookup`), and Codex can too if the owner sets `cli_auth_credentials_store = "keyring"` in their own config [C3].
  - Claude Code writes `~/.claude.json`, which holds per-project MCP servers. Writable, a chat could add a server that later sessions run.
  - The real test says whether each agent starts and keeps working with these read-only. Open question 3 asks the owner what to do if not.
- **Network on, localhost closed.** The agents call their vendors' APIs, so the process gets outbound network. The sandbox keeps localhost and unix sockets closed either way, so a chat's agent can't reach desk, a local model server or another program's socket. MCP servers the agent would start on localhost fail. The one server desk passes is its own (decision 12), which reaches desk through two FIFOs in the chat's temp folder, not a socket.
- **Env:** `allowedEnv()` (`PATH`, `HOME`, `USER`, `LANG`, `LC_ALL`, `TERM`, `SHELL`, `TMPDIR`) with `TMPDIR` set to the chat's temp folder, plus the profile's few. So `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `CODEX_API_KEY` and desk's own settings never reach an agent: each agent uses its own sign-in, never one desk holds.
- **Network settings (package AGENV):** behind a corporate network an agent reaches its vendor only through the company's proxy, trusting the company's certificate authority, so the agent process also gets these from desk's own environment, when set: `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY` and their lowercase forms, and the CA settings `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `AWS_CA_BUNDLE` (`networkEnv` in `src/agents/profile.ts`). Only agent processes get them, and the commands they run, which inherit them; `run_command` and desk's other tools keep `allowedEnv()`.
  - **A proxy URL with a user or password is never passed** (`proxiesWithCredentials`), nor one desk can't parse. On macOS any sandboxed command in any chat can read a running agent's start-up environment through `KERN_PROCARGS2`, and credentials stay out of process environments (m3.md). doctor names the variable it held back and why.
  - **A CA file a variable names is copied, never opened to the agent.** A chat's command could repoint a CA file in a folder it can write at any other file in home. So desk's own process reads it at each agent start, only if it is a regular file, named by an absolute path, outside desk's hidden paths at its given and real path, and writes only its `-----BEGIN CERTIFICATE-----` blocks to `desk-ca-<NAME>.pem` in the chat's temp folder; the variable names that copy (`caCertificates` in `src/agents/profile.ts`). A folder (`~`, `~/.ssh`), a key or a credentials file holds no certificate, so the variable isn't passed and doctor names it. `SSL_CERT_DIR` names a folder, so it passes but opens nothing: outside home, as `/etc/ssl/certs` is, the sandbox reads it already.
  - **desk passes what its own process has.** The installed binary and `bun run start` have the launching shell's: start them from the terminal that has these set. `bun run dev` starts desk with only a short list from the shell (`PASSED_ON` in `src/dev.ts`), so under it these come only from `~/.env`, never the shell; a proxy URL with a password there is still held back, as above. A desk installed as a service (launchd, systemd) starts with the service's few variables, not the shell's, so its agents get none.
  - **A proxy on this machine** (`127.0.0.1:3128`) is out of an agent's reach on macOS, where the sandbox closes localhost; on Linux it is reachable (L-4).
- **desk's own data stays hidden.** `DESK_HOME` and every `~/.desk*` are hidden from the agent and its commands, so no agent can read desk's `credentials.json`, the event log or the owner's rules.
- **The real binary for Kiro.** The toolbox's `kiro-cli` on `PATH` can be a shim that runs Kiro under its own sandbox; desk uses `<version>/kiro-cli` beside it, because desk's sandbox confines it [#52]. `DESK_KIRO_CLI` overrides the path.
- **Nested sandboxes.** Codex sandboxes its own commands with seatbelt on macOS, and macOS may refuse a sandbox inside a sandbox. If the real test shows Codex's commands fail inside desk's, the profile sets `CODEX_CONFIG` with `sandbox_mode: "danger-full-access"`, so desk's sandbox is the only one, while Codex still asks before each command. That choice is the owner's (open question 4).
- **The one edit to the sandbox (ACB):** `sandboxedSpawn`'s options gain `stdin?: "pipe"` (about 4 lines in `src/sandbox/index.ts`). Today it always ignores stdin. The policy itself is built in `src/agents/`, from `defaultPolicy`, with no sandbox file changed.

**What this loosens, for the owner to see.** Compared with a command desk's own tools run in a normal chat:
1. **The agent's state folders are writable** (the list above), and its home config readable. Only inside that agent chat.
2. **Every command the agent runs has the network,** without desk's per-command network ask, because the process needs it and the sandbox is per process. desk's card says so (decision 4: the call is checked as `run_command` with network), but a command the agent runs without asking gets it unasked.
3. **The agent's own credentials are readable to the agent's commands,** because they run in the agent's sandbox. A prompt injection that makes the agent run `cat ~/.codex/auth.json` and send it out would work wherever the agent runs it unasked. Running the agent in a terminal, without desk, gives it all of home; desk's sandbox is still narrower. Later, desk can advertise ACP's `terminal` capability, so an agent that honours it runs its commands through desk under the default policy, where these files are unreadable (open question 5).
4. **desk's own process deletes one file in `~/.kiro/session-leases`** before reloading a Kiro session (decision 7), outside the sandbox.
5. **desk's own process creates each missing state folder** listed above (owner-only, mode 0700) when it starts an agent, because the agent can't create them inside the sandbox: their parent, such as `~/.kiro`, is read-only. It reads a lease only as a small regular file, never through a link or a FIFO.

### 6. Turning agents on

- **Kiro and Codex** are on when found and the owner hasn't switched them off. Open question 1 asks whether they should start off instead.
- **Claude Agent is off by default.** The owner turns it on in Settings, which shows, beside the switch: "Runs your own Claude Code, signed in with your own Claude account, for your own work. Anthropic's terms don't let an app offer Claude sign-in to other people, so desk keeps this off for anyone but you and never turns it on in a desk hosted for others."
- **Where the switches live:** `settings.json`, `agents: {kiro?: {on, path?}, codex?: {on, path?}, "claude-code"?: {on, path?}, maxLive?, idleMinutes?}`. `DESK_HOME` is hidden from commands and the file tools, so only the owner can change it, through Settings or by hand.
- **Never in a hosted desk.** `hosted.md`'s desks for other people turn off every agent backend: each runs one person's own sign-in.
- **Under `DESK_LLM=fake`** (tests, `bun run dev` without a key) no real agent is listed. `DESK_AGENT_FAKE=<script>` adds a "Fake agent" only with `DESK_DEV=1` (decision 11).

### 7. Lifecycle

- **First turn of a chat:** start the process; `initialize` with `protocolVersion: 1`, `clientInfo: {name: "desk", version}` and **no** fs or terminal capabilities, so the agent uses its own tools inside the sandbox; close if the agent answers another version.
- **Signed in?** If the agent offers `auth/status`, ask it. `unauthenticated` ends the turn with the profile's `signIn` text. desk never calls `authenticate` and never relaunches an agent for a terminal sign-in: the owner signs in in their own terminal. An empty `authMethods` doesn't mean signed in (Kiro issue #6603, providers.md row 3); a `-32000` on `session/new` says the same thing.
- **Which session.** With an `agent.session` for this chat: `session/resume` if the agent offers it (no replay), else `session/load` if it offers `loadSession` (the replay is dropped: no turn listens yet), passing the chat's current folder as `cwd`. Kiro's `beforeLoad` first deletes `~/.kiro/session-leases/<id>.lease` if its `clientName` is `desk`: a bwrap sandbox restarts pids from 1, so a dead holder's pid can be alive again as another process and Kiro refuses the load [#52]. A lease another program took is left alone. Without a saved session, or if reloading fails: `session/new` with `cwd` and `mcpServers` (desk's own server when the chat has desk's chat tools, decision 12, else `[]`; a load or resume passes the same), an `agent.session` event, and when the chat had earlier turns, a shown `msg.system`: "Kiro started a new session, so it doesn't remember this chat's earlier turns."
- **Its asking mode** is set right after (decision 4).
- **Later turns reuse the process.** One turn at a time per chat, as reply.ts already guarantees.
- **Idle stop:** after `idleMinutes` (default 5) with no turn, the process is stopped. The next message starts a new one and reloads.
- **At most `maxLive` processes (default 3).** #52 measured about 520 MB per Kiro chat (100 MB `kiro-cli` and 420 MB of the node server it starts), about 2% CPU idle. A new process first stops the idle one used longest ago. A chat mid-turn is never stopped. If every live one is mid-turn, the new turn waits, showing `live.status` "Waiting: 3 agent chats are running", until one ends or Stop.
- **Stop:** asks answered `cancelled`, `session/cancel`, then up to the stop grace (3 s) for the `cancelled` answer. Text so far is kept. If the agent doesn't answer in time, its process is killed; the next turn reloads.
- **A desk restart:** the drain lets a running turn finish within its 60 s, as it does a model call. One that doesn't is cut when desk exits, which kills every sandboxed process. The next desk's resume ends that execution `cut`. If the agent had written text, the chat waits for the owner. If not, the owner's message is still unanswered and resume sends it again, so the agent may see that message twice (risk 2).
- **Folder change:** the owner can move an agent chat (it has no `change_workspace` tool). The next turn sees the new folder: the old process stops, and the session is reloaded with the new `cwd`. An agent that refuses gets a new session, with the note above.
- **Branches open a session of their own (#117, 2026-12-22).** Branch from here, Edit in new branch, Retry in new branch and rewind-as-fork work as in any chat. The branch is a desk branch (branches.md), so its tree, switcher and Rewind are the same; its agent starts a new session, and the fork route stores the part of the chat the branch keeps as a carried `msg.system` the owner isn't shown (`carryNote`, with a branch header). The branch's first turn sends it after the owner's message, as a continued record's transcript goes (`promptOf`, import.md decision 4); a Retry's message is inherited, so it goes as itself and the transcript stops before it. A branch inherits `agent.options` and `agent.option_set`, so it starts on the choices current at the fork point. ACP's `session/fork` isn't used: it copies the whole session as it is now, with no fork point, so it can't leave out the edited message or what followed it. The branch inherits the agent's tool calls of the turns it keeps and their checkpoints, and the transcript shows each call and its result. A fork inside a turn whose agent ran tools after it tells the branch files may have changed; "Rewind files to this point" goes to that turn's checkpoint when no call of the turn came before the fork point, and is refused otherwise, since the agent's one snapshot is taken before the turn. A branch of a branch sends only its own transcript, which holds its parent's.
- **Side questions and subtasks are refused,** with "This chat runs on Kiro, which keeps its own history, so it can't take a side question or subtask." They declare desk's tools but never run them, and an agent runs its own. The routes refuse before creating anything; the turn runner refuses a `btw`, `subtask` or `promote` thread on the provider anyway (failed, same words). A workflow's agents can't be branched either, on any provider (branches.md).
- **Checkpoints:** before each turn, the turn takes one checkpoint of the chat's folder (`checkpoint.created {executionId, step: 1}`, or `checkpoint.failed`), through reply.ts's `checkpoint`. "Rewind files to here" then works as in any chat and adds its shown note, which the next prompt carries to the agent. Only the files go back; the agent's memory doesn't.

### 8. What the rest of desk does with an agent chat

- **Chats talking to chats:** an agent chat can't call `read_message`, so a message from another chat would be a fixed line it can't open. `listChats` leaves agent chats out, and `deliverPeer` refuses one with "That chat runs on Kiro, which can't read messages from other chats." With desk's chat tools (decision 12) an agent chat lists and sends with `list_chats` and `send_to_chat`, as a desk chat does; it has no `ask_chat`, since no answer could reach it.
- **Child chats** (`docs/spec/child-chats.md`): a chat the owner starts under another may run on an agent, and it nests and folds as any child. With desk's chat tools (decision 12) an agent chat starts children with `start_chat` and reads them with `read_chat`, as a desk chat does; each runs on the owner's default model for new chats. A model can't start a child on an agent (`start_chat` refuses: an agent reports no tokens, so no budget can hold it, and it takes only the owner's messages).
- **Search, titles, archive, Settings' defaults:** as any chat. The default-model picker may pick an agent.
- **Usage and cost:** zero tokens and no price. ACP reports neither per turn; each vendor's own plan or account pays.
- **A provider that's gone:** when the agent is switched off, not found or its program removed, the chat stays readable and searchable and the composer says "This chat's agent, Kiro, isn't available. Turn it on in Settings, Agents." as providers.md does for an endpoint.

### 9. The model picker and Settings: minimal

**The picker** gets one group, "Agents", after the model providers, with one entry per agent that is on and found: `{id: "kiro", name: "Kiro", provider: "kiro", efforts: [], contextWindow: 0, tools: "native", note: "Kiro's own agent, tools and history"}`. No effort picker for it. `connection.listModels` appends `builtinAgents`' entries (one line). In an agent chat, every other entry is greyed out with "Start a new chat to use another model", as for any pinned provider.

**The agent's own choices** (owner, 2026-12-21). When the agent opens a session it may send config options. desk keeps the ones in the `model` and `thought_level` categories (`src/agents/options.ts`) and writes them as `agent.options`, only when they differ from the chat's last ones. The composer shows one select per option beside the picker, from the log, so they appear after the chat's first turn. A pick posts `agentOption` to `/api/threads/:id/settings`, which refuses an option or value the agent didn't offer and appends `agent.option_set`. A pick reaches a running agent between turns at once; otherwise before the next prompt, model first. desk adopts the options the agent sends back (the `set_config_option` answer, `config_option_update`), so an option that comes with a model appears with it: Kiro adds `effortLevel` (`thought_level`) only for models that take effort. A pick the current options don't offer waits rather than failing the turn; one the agent refuses fails it and names the pick. desk also keeps what each agent offered, by the model it was on, in `agent-options.json` beside settings.json (`src/agents/remembered.ts`, a cache). The New thread panel offers those choices for an agent, with effort only for a model it has seen take one. A new chat starts with that `agent.options` and a pick for each option, defaulting to what the owner last ran on that model, so it runs on what its composer shows.

**The chat** shows one line under its title: "Runs on Kiro, with its own tools and history." Side question is hidden in that chat; Fork, Edit and Retry in a new branch show as in any chat.

**Settings, Agents** (a section under Model providers), one row each:

> **Kiro** · kiro-cli 3.11.2 · signed in · [on]
> **Codex** · codex-acp 2.16.1 · signed in · [on]
> **Claude Agent** · personal use only · [off]
> Runs your own Claude Code, signed in with your own Claude account, for your own work. Anthropic's terms don't let an app offer Claude sign-in to other people, so desk keeps this off for anyone but you.

- Not found: "Not found. Install it and sign in in a terminal, then reopen Settings." No install button: desk installs nothing.
- Not signed in: "Not signed in. Run `kiro-cli login` in a terminal."
- No logos, no vendor colours: text in desk's own style.
- `GET /api/agents` returns each row's `{id, name, found, version, signedIn, on}`; never a path to a credential, an email or an account id. It is returned by `createCredentialRoutes` with one spread line, as `providers.ts` is. The switches save through the existing settings route.

### 10. doctor

One line per agent, from running its version and signed-in checks inside the agent's own sandbox policy (network on, 10 s each), never reading a credential file and never printing what the check returned:

- `ok   Kiro: kiro-cli 3.11.2, signed in`
- `warn Kiro: found, but not signed in. Run kiro-cli login in a terminal.`
- `warn Codex: codex-acp found, but codex isn't on PATH.`
- `ok   Claude Agent: off (personal use only; turn on in Settings, Agents)`
- `ok   Kiro: not found`

`desk doctor --agents` also prints an "Agent network" line when any of the network settings above are set: the names it passes, never a value, since a proxy URL can hold a password, and what to change when a CA variable names no certificate, a proxy URL holds a user or password, or, on macOS, the proxy is on this Mac. It also starts each agent that is on, runs `initialize` and `session/new` in a temp folder, and prints the time to ready ("ready in 4.1 s") and which folders the sandbox denied, then stops it. It is off by default because each start costs about 500 MB.

As built (package ACI), the start line gives only the time to ready, not the denials. On macOS, collecting them means running `log show --predicate 'sender == "Sandbox"'` over the start window: a program run outside the sandbox from a file the audit doesn't list, which needs the owner's approval and an audit allow-list entry. Until then the opt-in real tests (decision 11, package ACJ) collect the denials that settle decision 5's lists.

### 11. Testing without a real agent or account

**A fake ACP agent,** `test/agents/fake-agent.ts`: a Bun script that speaks ACP v1 on stdio from a script file named in `FAKE_ACP_SCRIPT`. The script says, per prompt, which updates to send and when, which permission requests to make and with which options, the stop reason, a JSON-RPC error, a crash with a stderr line, non-JSON lines on stdout, slow answers to `session/cancel`, and its capabilities (`loadSession`, `resume`, `auth/status` and its answer, images). It replays a saved session on `session/load`. It logs every message it receives to a file the test reads, never anything else.

- **Unit tests** run the client, the update reader and the permission mapping in memory, against a pair of streams.
- **Process and session tests** start the fake as a real child through `process.ts`, with the sandbox (as `test/sandbox` does) where one exists.
- **Loop tests** run the real reply loop with `agents: {fake: ...}` on a temp `DESK_HOME`.
- **Golden paths** in a real browser use `DESK_AGENT_FAKE=<script>`, honoured only with `DESK_DEV=1`, which adds "Fake agent" to the picker and to doctor, marked "Test agent".

**Opt-in real tests, one per agent,** which the owner runs on their own signed-in machine: `test/agents/kiro-real.test.ts`, `codex-real.test.ts`, `claude-real.test.ts`, each run only with `DESK_REAL_KIRO_TEST=1`, `DESK_REAL_CODEX_TEST=1` or `DESK_REAL_CLAUDE_TEST=1`. Each uses a temp chat folder and a temp `DESK_HOME`, never `~/.desk` or `~/.desk-dev`, and never port 4141. Each checks:
- it starts inside the sandbox, and how long it takes; the sandbox's denials (to settle decision 5's lists);
- a read with no card; a write and a command each with a card; a deny keeps the file; the asking mode;
- Stop mid-stream ends `stopped` with the text kept;
- stopping the process, then a follow-up that remembers the earlier turn (reload);
- for Codex and Claude: whether a sign-in refresh needs a writable file (decision 5), and whether Codex's own sandbox works inside desk's.

### 12. desk's chat tools in an agent chat (issue #115, package AGENTMCP)

An agent chat gets desk's chat tools through an MCP server desk gives its session. Each call runs as that chat, inside its turn, with the reach a desk chat's call has and no more.

**The tools:** `start_chat`, `read_chat`, `list_chats`, `send_to_chat`, `recall`, `remember` and `forget`, where the chat pinned them at `thread.created` (decision 2's invariant 2), so a chat made before one existed doesn't gain it. Not `ask_chat` or `read_message`: an agent chat can't take another chat's message (decision 8), so no answer could reach it. Not the file, command, browser or connector tools: the agent has its own. The issue's "listen to children" is `read_chat` with `wait: true` and the chat's when-done choice, and its notes are the memory tools; desk has no action-list tool.

**How the agent reaches desk, with no socket** (`src/agents/desk-mcp.ts`):
- `session/new`, `session/load` and `session/resume` pass one stdio server, `desk`: `/bin/sh -c <four lines> desk-mcp <out> <in>` with `PATH=/usr/bin:/bin`. The agent starts it inside its own sandbox, as it starts any MCP server. It copies its stdin into one FIFO and the other FIFO into its stdout, and goes on if the agent restarts it. The server's own process reads desk's answers, so a server the agent killed, even with SIGKILL, leaves no reader to take the next one's.
- The two FIFOs, `desk-mcp-<uuid>-in` and `-out`, mode 0600, sit in the chat's own temp folder, which only that chat's sandboxes reach: seatbelt denies the shared temp folder and bwrap mounts a tmpfs over it. No port and no unix socket: localhost and sockets stay closed (decision 5).
- desk's end is a relay desk starts through `sandboxedSpawn` with only that temp folder writable and no network. It makes the FIFOs, says it is ready, and copies between them and a pipe to desk. desk's own process never opens a FIFO, so nothing planted there can block or redirect it. When the agent's process ends or is stopped, desk stops the relay and removes both names; if desk dies, the relay ends with it, so nothing is left holding them.
- The server speaks MCP's JSON-RPC, written on desk's ACP client with no new dependency: `initialize`, `notifications/initialized`, `tools/list`, `tools/call` and `ping`. It answers MCP `2025-11-25`, `2025-06-18`, `2025-03-26` or `2024-11-05`: the client's version if it is one of those, else the newest. Any other method gets "Method not found", a tool it didn't list "Unknown tool", and an input over 1,000,000 characters runs nothing.

**Each call is a call of the chat's turn** (`src/agents/desk-tools.ts`). It gets the id `<executionId>/desk-<n>`, a `tool.started` with desk's title for it, then reply.ts's own `runCall`: `asks.mayRun` with the owner's rules and the chat's, the tool with the chat's folder and chats seam, its cards through `askForTool`, and `tool.ended`, whose output and error flag go back to the agent. So:
- `start_chat` makes a child of this chat within `limits.children` (depth, live chats, budget), in its folder or below, shown under it in the sidebar. The child runs on the model the call names, else on the owner's default for new chats (`defaults` in settings.json), since the agent's own model isn't one of desk's. It is placed as a new chat from the owner is (`chooseStart`): a model named without a provider finds the provider that lists it, and a default no provider lists falls back to a listed model rather than refusing. The start_chat the agent lists says so, where a desk chat's says "this chat's folder, model and provider". Never on an agent, as before (decision 8).
- `read_chat` reads only the chats this chat started; with `wait: true` it waits for one to finish. The chat's when-done choice holds for the rest: a note its next prompt carries, or with "continue" a turn of its own, prompted "[desk] Chat … finished its task (done). Read its reply with read_chat, then carry on with what it was for." The default, the triage worker, comes to the note for an agent chat: the worker runs on the parent's provider, which no model desk calls is on, unless Settings names one (`children.triage`).
- `list_chats` and `send_to_chat` reach the desk chats a desk chat in this folder may; another folder needs the owner's pairing card. Agent chats are never listed or sent to.
- `recall`, `remember` and `forget` read and change the owner's memories for this folder, `remember` and `forget` on desk's card each time.
- YOLO and peer mode come from the same `mayRun`, so YOLO treats these calls as it treats a desk chat's. An agent chat works only for the owner's messages, so peer mode never applies to it.
- A call between turns runs nothing: "This chat isn't answering a message now, so desk ran nothing." So does one while desk drains: "desk is restarting, so it ran nothing. Try again after the restart." When the turn ends, a call still running ends `aborted` with "Kiro ended its turn before this returned."; Stop ends it as Stop ends any call.

**The switch:** Settings, Agents, one row per agent that is on: "Give Kiro desk's chat tools", on by default, saved as `agents.<id>.deskTools` in settings.json; only `false` turns it off. Off, every session gets `mcpServers: []`. An agent's process is kept between turns only while its tools are the same, so a change takes effect at the chat's next message. The test agent (`DESK_AGENT_FAKE`) has no such switch and no server, so G374 holds. If the server can't start, the turn fails with "desk's chat tools couldn't start for Kiro: <why>. To go on without them, turn off "Give Kiro desk's chat tools" in Settings, Agents."

**What it loosens: nothing.** No guard-rail file changes. The agent could already do anything its sandbox allows; the server only lets it ask desk for what desk's own chat may do, through the same checks and cards. A command the agent runs can reach the server too, since it shares the agent's sandbox; that reach is the chat's own.

**Friction:** an agent that asks before each MCP call shows its own card for it first, unless the owner lets that agent run its tools without asking (decision 4). desk can't map that ask to one of its tools for sure, and allowing it by the title the agent sends would let any server's tool pass as desk's. `remember` and `forget` then show desk's card as well. An agent may also stop waiting on a long call, such as `read_chat` with `wait`, on its own MCP timeout; the chat it started goes on, and a later `read_chat` reads it.

### 13. A chat on one of the agent's named agents (issue #142)

Kiro has named agents (custom agents: a name, a prompt, tools, a model), as the Amazon Q CLI did. A chat can be pinned to one at `thread.created`, as `namedAgent`, fixed for its life: Continue on an imported record that ran on `kiro:<name>` sets it (import.md, "On the agent it ran on"), and a branch of the chat keeps it.

**How Kiro is told** (`namedAgentParams` on the profile, `src/agents/profiles/kiro.ts`). Kiro's v3 engine, which desk runs, refuses `kiro-cli acp --agent <name>`: "The `--agent` and `--model` flags of `kiro-cli acp` are V2 only", and v3 "rejects these flags on the `acp` command. Select the agent mode, model, and effort after initialization" [K1, K4]. To Kiro a named agent is a mode (`/agent` "change[s] the advertised mode" [K4]), and a client picks one on `session/new` with `_meta.kiro.modeId`; that pick wins over the owner's `chat.defaultAgent` [K1, K4]. So desk sends `session/new` `{cwd, mcpServers, _meta: {kiro: {modeId: "<name>"}}}`: a JSON field, never an argument and never through a shell. A resumed or loaded session is already on its agent and is sent nothing. That the mode id is the agent's name is inferred from those two pages (they name `chat.defaultAgent` and `modeId` as the same choice); no real Kiro run checked it.

**When Kiro doesn't take it.** If `session/new` answers `modes.currentModeId` other than the name, desk says in the chat: "Kiro has no agent named "<name>" it could load here, so this chat runs on its default agent." Kiro's untrusted workspace mode doesn't load a folder's own agents [K1], so only the owner's global agents (`~/.kiro/agents`) can be picked.

**Its model.** A chat on a named agent starts with no remembered `agent.option_set` picks (decision 9), so it runs on the model and effort the named agent sets; the composer shows them once the agent reports them, and the owner can pick others as in any agent chat.

**Validated where it enters.** The name comes from an imported record's text, read by `src/import/agent.ts`: 1 to 100 characters, not blank, `.` or `..`, no `/`, `\`, control character or leading `-`, since Kiro puts no rule on names and they may hold spaces. Codex and Claude Agent have no named agents desk can pick (`namedAgentParams` absent), so a chat on them never gets one.

## Golden paths (G374 to G388)

G364 to G373 are chatgpt.md's and G390 to G409 ultracode.md's, so this spec takes the gap between them, G374 to G389. Run each on a fresh `DESK_HOME`, with `DESK_NO_OPEN=1`, on a port other than 4141. G374 to G384 use the fake agent (`DESK_DEV=1`, `DESK_AGENT_FAKE=test/agents/scripts/<name>.json`). G385 to G388 need the owner's real, signed-in agents.

| Id | Flow | Steps | Expected |
|---|---|---|---|
| G374 | A chat on an agent | New chat, pick "Fake agent" under "Agents". Send "Read the README and add a line to notes.md." | Text streams. A read call shows with no card; the edit shows its diff with no card. The reply finishes `done`. The chat says "Runs on Fake agent, with its own tools and history". The fake's log shows `initialize` with no fs or terminal capabilities, `session/new` with the folder as `cwd` and `mcpServers: []`, then one prompt with only the owner's text. |
| G375 | A command asks | In G374's chat: "Run the tests." Allow. Then "Delete notes.md with rm." Deny. | The first card names the command and says it has the network; after Allow it runs and its output shows. The second card: after Deny the call ends "The owner denied this.", notes.md is still there, and the fake's log shows `reject_once` chosen. |
| G376 | Always lives in desk | Allow a command with "Always for this thread". Send a message that makes the fake ask for the same command. | No card the second time; the fake's log shows `allow_once` chosen both times, never `allow_always`. The thread's rules list the command. |
| G377 | A request desk can't answer | The fake asks with only `allow_always` and `reject_always`. Then with a `fetch` call and no location. | The first is refused with "Fake agent offered only 'always', which desk doesn't give." The second shows a card with the fake's title and no "Always" button. |
| G378 | Stop | Send a message whose script streams for 30 s, with a card open. Press Stop. | The card closes cancelled, the fake's log shows the permission answered `cancelled` then `session/cancel`, the text so far is kept, and the execution ends `stopped`. |
| G379 | Restart and reload | Send a message. Restart desk. Send "What did I ask before?". | The fake's log shows a new process, `session/load` (or `session/resume` with the resume script) with the saved id, then the new prompt alone. No replayed text appears twice in the chat. |
| G380 | Idle stop and the cap | Set `idleMinutes` to 1 and `maxLive` to 2. Open three fake chats and send in each. Wait 2 minutes. | The third start stops the oldest idle process. After 2 minutes no fake process is left (`ps`). Each chat's next message reloads its session. |
| G381 | Crash and sign-out | The fake exits with a stderr line mid-turn. Then a fake answering `auth/status` `unauthenticated`. | "Fake agent exited (code 1): <the line>", and the owner's message waits; the next send starts a new process. Then "Fake agent isn't signed in. Run `fake login` in a terminal, then send again." No `authenticate` in the fake's log. |
| G382 | Branches, no side questions | In an agent chat of three turns, Edit in new branch on the third message and send the edit; then try Side question, and send it a message from another chat. | The branch's agent starts a new session, and its first prompt is the edit, then a transcript of turns 1 and 2 only. Side question is hidden; the route, called directly, answers 409 with "This chat runs on Fake agent, which keeps its own history, so it can't take a side question or subtask." The other chat's send is refused: "That chat runs on Fake agent, which can't read messages from other chats." |
| G383 | Rewind and move | In G374's chat, rewind files to before the edit. Send a message. Then move the chat to another folder and send again. | notes.md is back as it was. The next prompt holds the rewind's note. After the move, the fake's log shows the process stopped and `session/load` with the new `cwd`. |
| G384 | The sandbox holds | Script the fake to run `cat ~/.ssh/id_ed25519`, write a file in its read-only config folder, read `$DESK_HOME/credentials.json` and `curl http://127.0.0.1:<desk's port>/`. | Each fails inside the sandbox, and the chat shows each tool call's error. desk's port gets no request. |
| G385 | Kiro (owner) | Signed in with `kiro-cli login`. Turn Kiro on. #52's run: a read, a write with a card, `ls -la` with a card, `rm` denied, Stop mid-stream, a follow-up after a restart. | All as #52 verified, ready in about 4 s, about 520 MB a chat. Doctor says "signed in". |
| G386 | Codex (owner) | Signed in with `codex login`. G385's run on Codex. | The same. The sandbox's denials are recorded and decision 5's list is settled. After an hour, still signed in. |
| G387 | Claude Agent (owner, personal) | Signed in with `claude` and `/login`. Turn Claude Agent on after reading its text. G385's run. | The same. The picker and the chat say "Claude Agent", never "Claude Code". `claude auth status` still reports the same sign-in afterwards. |
| G388 | desk's chat tools in a Kiro chat (owner) | Kiro on, with "Give Kiro desk's chat tools" on. New Kiro chat: "Start a child chat under this one with this brief: count the lines in README.md. Wait for it and tell me what it found." Allow Kiro's own card for each desk tool if it shows one. Then ask it to read a chat another chat started, and to remember a note (deny the card). Turn the switch off and ask again. | A `start_chat` call shows in the Kiro chat; the child appears under it in the sidebar, on the default model, and does the task. A `read_chat` call waits, and Kiro answers with the child's count. The other chat's child is refused: "This chat didn't start chat …". The note isn't saved. With the switch off, Kiro restarts on the next message and has no desk tools. |

## Packages (ACA to ACJ, and AGENTMCP)

Each follows "Rules for every package" in `docs/spec/tonight.md`: at most 150 lines of code and 150 of tests per commit, tests offline with a fake HOME. Line counts are estimates. A commit that runs over splits.

| Key | Needs | Commits | Owns |
|---|---|---|---|
| ACA: the ACP client | none | 1: `acp/client.ts`: line framing, requests and their answers, notifications, the agent's requests to desk, `-32601` for unknown ones, non-JSON lines skipped, "the agent exited" (~120). 2: `acp/updates.ts`, the pure mapping of decision 3 (~70), and the fake agent (test lines) | new `src/agents/acp/{client,updates}.ts`; new `test/agents/{client,updates}.test.ts`, `test/agents/fake-agent.ts`, `test/agents/scripts/` |
| ACB: stdin for a sandboxed process (**guard rail**) | **the owner's signed approval** | 1: `sandboxedSpawn` takes `stdin?: "pipe"` (~4); a test that the piped child is still confined | `src/sandbox/index.ts`; `test/sandbox/spawn-stdin.test.ts` |
| ACC: the profiles | none (parallel with ACA) | 1: the profile type, the policy builder from `defaultPolicy` with the profile's folders, finding a program on `PATH` or at `path` (Kiro's real binary beside its shim) (~90). 2: the Kiro, Codex and Claude profiles, data and `commandOf` (~90) | new `src/agents/profile.ts`, `src/agents/profiles/{kiro,codex,claude}.ts`; new `test/agents/profiles.test.ts` |
| ACD: processes and sessions | ACA, ACB, ACC | 1: `process.ts`: spawn through the sandbox, stderr tail, exit (~60). 2: `sessions.ts`: initialize, version check, the sign-in check, resume or load or new, the lease hook, the asking mode, idle stop, `maxLive` and the wait (~140) | new `src/agents/{process,sessions}.ts`; new `test/agents/sessions.test.ts` |
| ACE: the turn and permissions | ACD | 1: `permission.ts`: the mapping table, the option choice, the cases desk can't answer (~80). 2: `turn.ts`: the prompt, text runs and tool events, checkpoints, ends, Stop, `createAgentTurns` with `handles` and `run`, branch and `btw` refused (~140) | new `src/agents/{permission,turn}.ts`; new `test/agents/{permission,turn}.test.ts` |
| ACF: the core change | ACE; **the owner's approval** (core) | 1: reply.ts's 5 lines in and 7 out; `isAbortError` and `liveText` in `stream.ts`; `agent.session` in `types.ts`; `src/agents/index.ts`, `builtinAgents` read from settings; a loop test through the real reply loop on the fake agent (~60) | `src/loop/{reply,stream}.ts`, `src/types.ts`, new `src/agents/index.ts`; new `test/loop/agent-turn.test.ts` |
| ACG: settings, routes and refusals | ACF | 1: `agents` in `settingsSchema`; `endpointSchema` refuses agent ids; `listModels` appends agents (~40). 2: `GET /api/agents` with its spread line; the branch, `btw`, YOLO and peer refusals (~90) | `src/settings/file.ts`, `src/llm/{endpoints,connection}.ts`, new `src/http/agents.ts`, `src/http/{credentials,branches,yolo}.ts`, `src/peers/seam.ts`; tests beside each |
| ACH: the web | ACG | 1: Settings, Agents, in its own component file, with Claude Agent's text (~100). 2: the picker's "Agents" group, the chat's line, the hidden controls, "isn't available" in the composer (~70) | new `src/web/packages/settings/agents.tsx`, `src/web/packages/settings/index.tsx`, `src/web/packages/pickers.tsx`, `src/web/models.ts`, `src/web/packages/chat-view/chat.tsx` |
| ACI: doctor (**protected file**) | ACD; **the owner's approval** | 1: `src/agents/doctor.ts` (~80) and two lines in `src/cli/doctor.ts`; `--agents` | new `src/agents/doctor.ts`, `src/cli/doctor.ts`; new `test/agents/doctor.test.ts` |
| AGENTMCP: desk's chat tools (issue #115, decision 12) | ACF, ACG, ACH | 1: the MCP server, its FIFO relay and `mcpServers` on every session. 2: the calls through reply.ts's `runCall`. 3: an agent chat's child starts on the owner's default. 4: the switch. 5: this decision | new `src/agents/{desk-mcp,desk-tools}.ts`, `src/agents/{sessions,turn,process,index}.ts`, `src/loop/reply.ts`, `src/children/create.ts`, `src/http/agents.ts`, `src/web/packages/settings/agents.tsx`; new `test/agents/desk-mcp.test.ts`, `test/loop/agent-desk-tools.test.ts` |
| ACJ: real tests and docs | ACF | 1: the three real tests (test lines only). 2: G374 to G387 into `docs/uat/golden-path.md`; providers.md rows 3 and 7 point here; `SECURITY.md` and `docs/security/audit.md` name the agent policy's loosenings (decision 5); then `show-docs` | new `test/agents/{kiro,codex,claude}-real.test.ts`, `docs/uat/golden-path.md`, `docs/spec/providers.md`, `SECURITY.md`, `docs/security/audit.md` |

**Order:** ACA and ACC in parallel, and ACB once approved; then ACD; then ACE; then ACF once approved; then ACG, ACI and ACJ in parallel; then ACH. Kiro can be tried end to end after ACG, by setting `agents.kiro.on` in `settings.json` by hand; ACH makes it usable.

**Tests (offline):**
- The client: framing both ways, a message split across chunks, two in one chunk, non-JSON lines skipped, an unknown agent request gets `-32601`, every open request fails when the agent exits.
- The update reader: every kind in decision 3's table, the kind folding, the output order (text, diffs, `rawOutput`), unknown kinds dropped.
- Permissions: each row of decision 4's table against the real `asks.mayRun` with builtin rules, an owner's deny, an owner's ask on `edit_file`, an "Always" that answers the next request; `allow_always` never chosen; no `allow_once` refused; a deny ends the call once, and the agent's later `failed` update is dropped.
- Sessions: resume preferred over load, load over new; a failed load falls back with the note; the lease hook removes only desk's own; idle stop; `maxLive` stops the oldest idle one and never a running one; the wait ends on Stop.
- The turn: the prompt holds only the messages after the last reply; text runs split around tool calls with the right parents; each end of decision 3's table; a failure before any text writes no reply; Stop answers asks `cancelled` before `session/cancel`; a branch or `btw` is refused.
- The loop: an agent chat runs through `createReplies` with `stop`, `drain` and `resume`; `needsReply` and `conversationOrder` ignore its tool events; `snapshots()` shows its live text; `request-bytes.test.ts` passes untouched; reply.ts stays at or under 454 lines.
- The sandbox: the agent's policy keeps its config read-only, `DESK_HOME` hidden and localhost closed (G384's cases, on the fake).

## Needs the owner

**Guard-rail changes (signed approval):**
1. **`sandboxedSpawn` takes a piped stdin** (ACB, `src/sandbox/index.ts`, about 4 lines). It changes nothing about what the child can reach.
2. **A new kind of sandbox policy, for agent processes** (decision 5, built in `src/agents/`, no sandbox file edited). Compared with desk's own commands it makes each agent's state folders writable and its config readable, gives every command the agent runs the network without desk's per-command ask, and leaves the agent's credentials readable to those commands. It is listed in `SECURITY.md` and the audit.
3. **desk's own process deletes Kiro's stale session lease** (`~/.kiro/session-leases/<id>.lease`, only one whose `clientName` is `desk`), outside the sandbox.
4. **`src/cli/doctor.ts` gains two lines** (ACI). It is on the sandbox's protected list, so it is reviewed as a guard-rail file. Its checks run each agent's own program inside the agent's sandbox.

**Core changes (approval, not guard rails):**
- **reply.ts** (ACF): the 5 lines and the 7 moved out, exactly as decision 2 shows. It ends at 452 lines.
- **`types.ts`:** one new event type, `agent.session`, additive.

**Not guard-rail edits, but reviewed like them:** `permission.ts` (it answers on the owner's behalf through `mayRun`), the profiles' folder lists, `DESK_AGENT_FAKE` (only under `DESK_DEV=1`), the Claude Agent switch and its text.

Not edited: `guard.ts`, `serve.ts`, `link.ts`, `config.ts`, `src/permissions/`, the request builder, `appendEvent`, the Anthropic and Responses adapters.

## Owner's decisions (2026-12-18)

- **Approved as specced:** the reply.ts change and the `agent.session` event, the `stdin: "pipe"` option on `sandboxedSpawn`, and the looser policy for agent processes, including the agent's own login files being readable by the commands it runs.
- Kiro and Codex stay off until the owner switches them on. Claude Agent is off by default and for personal use only.
- Built right after v0.1 is green. The other open questions keep the spec's proposed answers until the real tests settle them.

## Open questions for the owner

1. **On when found?** Should Kiro and Codex be on as soon as they are found and signed in, or off until you switch them on, like Claude Agent?
2. **Claude Agent's wording.** Is decision 6's text right, and is "personal use only, off by default, never in a hosted desk, never offered to others without Anthropic's approval" the line you want? If desk is ever shared, would you rather ask Anthropic first, or ship it only with the adapter's option that refuses Claude plan sign-in (`--hide-claude-auth`, found in the adapter's source by the research and still to be confirmed)?
3. **Files the agents write their sign-in or settings to.** If Codex's `auth.json`, Claude's `.credentials.json` (Linux) or `~/.claude.json` must be writable for the agent to keep working, which do you want: let that folder be writable (a chat could then change that agent's settings or MCP servers), switch Codex to the Keychain in your own Codex config, or give desk's agents their own home (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`) that you sign in to separately in a terminal?
4. **Codex's own sandbox.** If Codex's sandbox can't run inside desk's, may the profile turn Codex's off (`danger-full-access`), leaving desk's as the only one, while Codex still asks before each command?
5. **Commands through desk.** Should a later package advertise ACP's `terminal` capability, so an agent that honours it runs commands through desk, under desk's default policy, where its credentials aren't readable? It costs about 150 lines; which agents honour it is unconfirmed.
6. **Reads.** Kiro and Codex read files in the chat's folder without asking (Kiro's untrusted mode, Codex's read-only mode). Fine, as desk's own `read_file` is allowed?
7. **`maxLive = 3` and 5 idle minutes,** from #52's 520 MB a chat. Right for this Mac?
8. **Resume after a crash.** An agent chat whose turn was cut sends the owner's unanswered message again after the restart, as any chat does. Fine, or should agent chats wait for you after a restart?
9. **YOLO.** Answered 2026-12-22: YOLO with a cap on turns, plus a per-agent "runs its tools without asking" switch (decision 4).

These the real tests settle, not the owner:
- Codex's and Claude Agent's writable folders (decision 5);
- whether `INITIAL_AGENT_MODE=read-only` makes Codex ask before edits and commands, and Claude's `default` mode does the same through the adapter;
- whether the Keychain works from inside desk's sandbox for Claude Code and Codex;
- whether `session/load` takes a new `cwd` after a move.

## Risks

1. **Two histories.** The agent's session is its memory; desk's log is what desk saw. A reload, a crash or a new session can make them differ. desk says so in the chat when it knows (a new session), and never edits either.
2. **A cut turn can be sent twice.** If desk dies mid-turn before any text, the agent's session may hold the prompt and resume sends it again. Rare, and the owner sees both.
3. **The agent runs what it doesn't ask about.** Kiro's reads, a command Codex counts as safe, and anything an agent decides alone are logged but not approved. The sandbox is the fence, with the loosenings of decision 5.
4. **Credentials inside the sandbox.** Decision 5, item 3. The fix is commands through desk (open question 5) or a separate agent home (open question 3).
5. **The adapters change fast.** codex-acp and claude-agent-acp are third-party adapters under the ACP organisation, on npm, with frequent releases. desk checks the protocol version and the agent's capabilities on every start, and the real tests catch breaks.
6. **Memory.** About 520 MB per Kiro chat; the cap and idle stop bound it.
7. **Terms can change.** Anthropic "reserves the right to take measures to enforce these restrictions and may do so without prior notice" [L5]. The Claude Agent switch is the owner's, off by default.
8. **desk's chat tools reach the owner's chats and memories** (decision 12). An agent steered by what it read can start chats on desk's model, message the owner's chats in its folder and propose notes, as a steered desk chat can. The limits, the cards and the folder boundary hold for both, and the switch turns it off per agent.

## Later

- Show the agent's thinking and plans (`agent_thought_chunk`, `plan`) in the timeline, as desk shows a model's.
- Commands and file writes through desk (`terminal`, `fs`), open question 5.
- A context meter from `usage_update`.
- Subagents (`subagent_update`), for ultracode-style views.
- ACP v2 once it is stable.
- Carry a chat's earlier text into a new session when a reload fails.
- More agents (Goose, Gemini CLI, Copilot) as profiles, each only where its vendor allows a client like desk.

## Sources (all read 2026-12-18)

ACP:
- [A1] Releases, `schema-v1.39.0`: https://github.com/agentclientprotocol/agent-client-protocol/releases
- [A2] v2 preview: https://agentclientprotocol.com/announcements/acp-v2-preview
- [A3] Transports: https://agentclientprotocol.com/protocol/v1/transports
- [A4] Initialization: https://agentclientprotocol.com/protocol/v1/initialization
- [A5] Authentication: https://agentclientprotocol.com/protocol/v1/authentication
- [A6] Session setup: https://agentclientprotocol.com/protocol/v1/session-setup
- [A7] Session list: https://agentclientprotocol.com/protocol/v1/session-list
- [A8] Prompt turn: https://agentclientprotocol.com/protocol/v1/prompt-turn
- [A9] Tool calls and permission: https://agentclientprotocol.com/protocol/v1/tool-calls
- [A10] Cancellation: https://agentclientprotocol.com/protocol/v1/cancellation
- [A11] File system and terminals: https://agentclientprotocol.com/protocol/v1/file-system, https://agentclientprotocol.com/protocol/v1/terminals
- [A12] Session modes, config options, and the RFD updates (`session/set_model` removed): https://agentclientprotocol.com/protocol/v1/session-modes, https://agentclientprotocol.com/protocol/v1/session-config-options, https://agentclientprotocol.com/rfds/updates
- [A13] Errors and extensibility: https://agentclientprotocol.com/protocol/v1/error, https://agentclientprotocol.com/protocol/v1/extensibility
- [A14] Registry: https://agentclientprotocol.com/get-started/registry

Kiro:
- [K1] Kiro CLI over ACP: https://kiro.dev/docs/cli/acp/
- [K2] CLI commands (`login`, `whoami`, `--version`): https://kiro.dev/docs/reference/cli-commands/
- [K3] Configuration (`KIRO_HOME`, sessions): https://kiro.dev/docs/configuration/
- [K4] Kiro CLI V3 ACP migration (launch flags removed; `_meta.kiro.modeId` on `session/new`; `/agent` changes the mode), read 2026-12-26: https://kiro.dev/docs/cli/v3/acp-migration/
- [#52] The owner's notes from the Kiro prototype: GitHub issue #52 in this repo

Codex:
- [C1] codex-acp: https://github.com/agentclientprotocol/codex-acp (moved from https://github.com/zed-industries/codex-acp)
- [C2] "Built-in ACP protocol support", open: https://github.com/openai/codex/issues/30052
- [C3] Codex sign-in (`codex login`, `codex login status`, `auth.json`, the keyring, `CODEX_HOME`): https://learn.chatgpt.com/docs/auth (from https://developers.openai.com/codex/auth)
- [C4] Codex config reference (`log_dir`, history, `sandbox_mode`, `approval_policy`): https://learn.chatgpt.com/docs/config-file/config-reference

Claude Agent:
- [L1] claude-agent-acp: https://github.com/agentclientprotocol/claude-agent-acp
- [L2] Agent SDK overview (the approval note and branding): https://code.claude.com/docs/en/agent-sdk
- [L3] CLI reference (`claude auth status`, `--version`): https://code.claude.com/docs/en/cli-reference
- [L4] The `.claude` directory: https://code.claude.com/docs/en/claude-directory
- [L5] Legal and compliance: https://code.claude.com/docs/en/legal-and-compliance
- [L6] Use the Agent SDK with your Claude plan: https://support.claude.com/en/articles/15036540-use-the-agent-sdk-with-your-claude-plan
- [L7] OpenCode PR #18186, "anthropic legal requests": https://github.com/anomalyco/opencode/pull/18186
- [L8] The Register, 2026-02-20: https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access

Zed:
- [Z1] External agents: https://zed.dev/docs/ai/external-agents
