# Awareness: a chat knows its harness

The owner, 2026-12-18: "Child chats is a fundamental part of desk, and the harness needs to know all the features of Desk so it can utilize it."

Before this, every chat started with one generic line (`config.defaults.system`). A GLM chat on OpenRouter said it didn't know which model it was, whether it was free, or that desk can branch a chat. Package key: **AWARE**. Golden paths: **G438** and **G439**.

## Decisions

1. **Composed once, at `thread.created`.** `src/http/threads.ts` writes the awareness block into the new chat's `system`, so invariant 2 (a thread's system prompt is fixed at `thread.created`) and invariant 3 (the request builder is pure, request N a prefix of N+1) hold unchanged. The request builder is not touched. Existing chats keep the system text they were made with; a branch keeps its root's, as before.
2. **What the block says**, at most about 350 tokens:
   - that the chat runs in desk, the owner's self-hosted workspace, and acts through tools;
   - the model and its provider as the picker shows them (the model list's name and id; Anthropic, the endpoint's own name, or its kind's preset name);
   - the price: input and output dollars per million tokens from `src/llm/prices.ts` (marked estimated) whenever desk has one, whatever the address; else `free` for an OpenRouter model whose id ends in `:free`, or for a local-model server (ollama, lmstudio, llamacpp) on a loopback address; any other kind on a loopback address (a proxy, or an ssh tunnel to a remote vLLM) says "no per-token price known; the server is at a local address"; else `price unknown`;
   - the folder the chat started in;
   - one line per desk feature, as the owner sees it, and a pointer to `desk_help`;
   - that the model can't press desk's buttons, so it tells the owner where they are.
3. **Each feature's line comes from its own package.** A package's `about.ts`, in its UI package folder (`src/web/packages/<package>/about.ts`, plain data, no React), exports a `FeatureNote`: the UI package id, the tools it needs if any, a topic, one line, and a longer how-to. `src/awareness/notes.ts` is the one registration list, like `builtinTools`. A note whose package is in `settings.json`'s `disabledPackages`, or whose tools are all in `disabledTools`, is left out of new chats. A new package adds itself by adding its note to the list.
   - The guard-rail packages the UI never turns off (`SHOWS_GUARD_RAILS`, now in the plain data file `src/web/guard-rail-packages.ts` so the server reads it too) keep their notes whatever `disabledPackages` says, as the UI keeps them on.
   - YOLO's note is in only while the owner can turn YOLO on, decided from the same facts `/api/yolo` uses: the sandbox is on and the owner's yolo section has `available` (desk's `yoloSetting`, read when the chat is made). Its line claims "sandboxed and capped", which then hold; "risk-checked" is left out, since `riskCheck: false` turns it off.
   - A note that stays while any one of its tools is on doesn't name its tools in its line: the other-chats line says "your chat tools", and its how-to says only the tools left on are in the chat's list.
   - The server has no package list of its own yet (the UI's `builtinPackages` imports React), so the server reads these data files, keyed by the same ids the owner turns off. When M8's package API lands, `about` becomes a field of the package itself.
   - **The children package's note** (`src/web/packages/children/about.ts`, topic `child chats`, tools `start_chat` and `read_chat`) is registered in `src/awareness/notes.ts` (child-chats.md, decision 12; built). It follows the same rules: it goes with its package, and with both tools off the line and the topic go too, so G440 (`docs/uat/golden-path.md`) checks its line and `desk_help child chats`, and G460 checks it gone.
4. **`desk_help(topic?)`** is a read-only tool. With no topic it lists the topics and their lines; with one it returns that note's how-to. It reads the registered notes, and on each call `settings.json` and `permissions.json` from desk's home as the routes do, so a package turned off since the chat began is neither listed nor explained (it gets the unknown-topic answer). It is in `builtinTools`, so new chats pin it; existing chats don't get it.
   - Its pinned description names no topic (the system prompt lists the features on when the chat began) and asks the model to call it when the owner asks how something in desk works, not before every claim.
   - It needs an `allow` row in `BUILTIN_RULES` (`src/permissions/rules.ts`) to run without a card, like `list_chats`. That file is a guard rail and the row loosens it, so it waits for the owner (see "Needs the owner"); until then each call shows the owner a card ("desk_help needs your approval"), and "Always for this thread" works. The approvals how-to says so.
5. **A model switch gets one note.** When the owner switches a chat's model, `/api/threads/:id/settings` appends `thread.model_changed` and then one `msg.system` naming the new model, its provider and its price. History is never edited. A chat can't change provider (providers.md, decision 3), so there is no provider-switch note.
6. **The owner's own system prompt is kept.** The block comes first, then a blank line, then the effective system prompt (the settings file's `defaults.system`, or the built-in line). An empty setting gives the block alone.
   - **Turning it off:** `"awareness": false` in `settings.json` gives new chats the owner's system prompt alone, and a model switch then appends no note. Existing chats keep the prompt they were made with. `desk_help` is a tool like any other, turned off with `disabledTools`.
7. **No clock in the block.** The date would make two chats made a second apart differ for no reason; the model already gets dates from what it reads.

## Golden paths (G438 to G439)

| # | Name | Steps | Expect |
|---|---|---|---|
| G438 | A new chat knows its harness | Fresh desk on the fake model, with its sandbox. New chat. Read its `thread.created` (`/api/log`). Then set "System prompt" in Settings to "Be kind.", turn off the `tangents` package, and start another chat. Then set `"awareness": false` in `settings.json` and start a third. | The first chat's `system` names desk, the model and provider, "price unknown", its folder, a line each for branches, side questions, other chats, rewind, approvals, YOLO, folders, Activity, Settings and chats, and ends with the built-in line. The second ends with "Be kind." and has no side-question line. The third's `system` is "Be kind." alone. An older chat's `system` is unchanged. |
| G439 | Ask desk for help, and switch the model | In G438's first chat, have the model call `desk_help` with no topic, then with `branches`. Answer each card. Then switch the chat's model in the picker and send "hi". | Each call runs without a card (N-AWARE-1, approved). The first call lists every topic on (not side questions, which G438 turned off); the second returns how branching works. After the switch, the log has `thread.model_changed` then one `msg.system` naming the new model, and the next request carries that note after "hi". |

## Test plan

- `test/awareness/prompt.test.ts`: the block's exact text for fixed facts and a fixed note list (Anthropic with a price, OpenRouter `:free`, a local endpoint, an openai proxy on a loopback address with a known price, a vLLM there without one, unknown); the owner's prompt after it; `awareness: false` gives the owner's prompt alone; under the 350-token budget (1,400 characters); a disabled package or all-disabled tools leave a note out; a request built from a thread with the block has fixed bytes (a fixed clock), and the next request extends it.
- `test/awareness/notes.test.ts`: a guard-rail package id in `disabledPackages` keeps its note; the YOLO note goes while YOLO can't be turned on; a note with several tools names none of them in its line.
- `test/awareness/tool.test.ts`: `desk_help` lists topics, returns a topic's help, and refuses an unknown topic by listing the known ones; with `tangents` turned off it neither lists nor explains side questions; its description names no topic.
- `test/http/awareness.test.ts`: a new chat has the YOLO line only while YOLO can be turned on (not with `available: false`, not unsandboxed); `awareness: false` gives the owner's prompt alone and no switch note.
- `test/http/settings.test.ts`, `test/http/routes.test.ts`: a new thread's `system` is the block then the owner's prompt; a model switch appends exactly one `msg.system` after `thread.model_changed`; an unchanged model appends nothing.
- `test/llm/request-bytes.test.ts` still passes unchanged: an old thread's bytes don't move.

## Needs the owner

- **N-AWARE-1:** add `{ tool: "desk_help", effect: "allow" }` to `BUILTIN_RULES` and `desk_help` to `READS` in `src/loop/asks.ts`, so the tool runs without a card. It reads only text desk ships. It loosens a guard rail; **the owner approved it on 2026-12-18**, and the default instruction in `src/config.ts` lost its "You are a helpful assistant running inside desk" sentence, which the block now covers.
- **N-AWARE-2:** may the owner's own system prompt come first, before the block? Built as decided in 6, block first; a setting for the other order waits for the owner's answer.
