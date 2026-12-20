# Providers: OpenAI and open models in v0.1, then every way to reach a model

Status: **planned 2026-12-17** at the owner's request ("can we support codex and other open source models?"). **The owner moved it into v0.1 on 2026-12-17:** the first half is built as packages OA to OH, as part of v0.1 and not after it (`docs/spec/v0.1-plan.md`, "Providers"). The second half (every other route) still comes after v0.1. The research used official vendor docs only, read on 2026-12-17; the sources close the first half.

This file has two halves. The first is the spec for desk's second model provider, built in v0.1. The second keeps the earlier plan (2026-12-15) for every other route: Bedrock, Kiro, ChatGPT sign-in, Gemini and agent backends. The first half replaces four things in it: row 4, the rule on reasoning across providers, the capability flags and the credentials layout.

## What the owner gets

In v0.1, since the owner's decision of 2026-12-17:

- **OpenAI's models with an API key:** GPT-6.3 Astra, GPT-6.2 Sol, GPT-6.1 Terra, GPT-6 Luna and the rest, with desk's tools, effort and prompt caching.
- **Open models:** gpt-oss, Qwen, Llama, Mistral and others. They run on this machine through Ollama, LM Studio, llama.cpp or vLLM with no key, or hosted on OpenRouter, Groq or Together with one.
- **Settings, "Model providers":** add a provider from a list, paste a key if it needs one, Check, Remove. If Ollama or LM Studio is running, desk offers to add it.
- **The pickers** group models by provider and say what each can do: tools ("weak at tools" or "no tools" when that's so), images, thinking, context size.
- **A chat keeps its provider.** Its model can change within that provider. Another provider means a new chat.
- **The guard rails are the same** for every provider.

## What "Codex" means here

- **OpenAI's Codex-named models are gone.** `gpt-5.3-codex` is deprecated. `gpt-5-codex`, the GPT-5.1 and GPT-5.2 Codex models and `codex-mini-latest` are shut down.
- **Codex now runs on OpenAI's main models.** It recommends GPT-6.3 Astra for demanding work, GPT-6.2 Sol for everyday coding, GPT-6.1 Terra when speed matters and GPT-6 Luna for focused tasks. With an OpenAI API key, this package reaches the same models, with desk's tools and guard rails.
- **Other ways in stay as planned.** Paying through a ChatGPT plan instead of an API key is the `chatgpt` package (row 5 below). Running the Codex agent itself is the `codex` agent backend (row 7).
- **OpenAI's open-weight models,** `gpt-oss-120b` and `gpt-oss-20b` (Apache 2.0), run locally or hosted like any other open model.

## Decisions

### 1. One package for every OpenAI-compatible server

`openai-compatible` covers OpenAI, Ollama, LM Studio, vLLM, llama.cpp, OpenRouter, Groq, Together and any other server that speaks the same API.
- **They all serve the Responses API** at `/v1/responses`: Ollama since 0.13.3 and LM Studio since 0.3.29. Groq's is in beta, and llama.cpp converts it into Chat Completions inside.
- **What differs is small and fixed:** the default address, whether a key is needed, a few request fields a server refuses, the system message's role, and where to learn a model's capabilities. That is a table of profiles (below), not a package each. Eight packages would repeat the same streaming, mapping and error code eight times.
- **A route that needs different code gets its own package:** `chatgpt` (sign-in, tool namespaces), or a Chat Completions package if a needed server's Responses endpoint can't be made to work.

### 2. The Responses API, stateless

Responses, not Chat Completions, because:
- **OpenAI's newest models need it for tools.** "Tool calling requires Responses" for GPT-6 Astra, GPT-6.1 Sol and GPT-6.1 Terra. GPT-6 Sol and GPT-6 Luna allow tools on Chat Completions only with no reasoning.
- **It returns reasoning desk can send back.** Reasoning items come encrypted with `store: false`, so a tool loop keeps the model's reasoning from step to step. Chat Completions returns none to send back.
- **Codex itself dropped Chat Completions** for custom providers (`wire_api = "chat"` is no longer supported). Any server that works with Codex works with desk.

Stateless, because desk's event log already holds the whole chat (invariant 1):
- Every request carries the whole input. desk never sends `previous_response_id`, and sends `store: false` wherever a server takes it, so OpenAI keeps no copy of a chat for later use.
- OpenRouter refuses stored state, Groq doesn't support it, and Ollama has none. Stateless is the one mode every server shares.

**The risk:** open servers' Responses endpoints are younger than their Chat Completions ones. Early in 2026, Codex users reported LM Studio streams dropping, vLLM failing and llama.cpp "kind of" working. So each preset is marked "untested" in Settings until its golden path (G304 or G312) passes against a real server of that kind.

### 3. A chat is pinned to one provider

- **`thread.created` gains `provider?: string`,** an endpoint's id. Absent means `anthropic`, so every existing chat stays as it is.
- **Replies are stored in their provider's own shape,** exactly as returned. For this package, `msg.assistant.content` is the response's `output` items: `message`, `function_call`, `reasoning`, and any other type, untouched. `msg.assistant.provider` holds the endpoint id.
- **The model can change within the provider** (`thread.model_changed`, as today). A model from another provider is refused: the picker greys those out with "Start a new chat to use <provider>", and the thread settings route answers 409.
- **Branches, side questions and rewind forks copy `provider`** from the chat they come from, as they copy its model and tools.

Why pin rather than translate a mixed history at the boundary:
- **Invariant 2** (history is append-only; replies are stored exactly as returned). Pinning sends back exactly what was stored. A mixed history would be translated for the other API on every request, and the translation loses things. Responses reasoning is encrypted for OpenAI alone. Claude's thinking is signed for Anthropic alone. A message's `phase` and item ids have no Claude counterpart. What the model sees would drift from what the log holds.
- **Invariant 3** (the builder is pure; request N is a prefix of N+1). In a pinned chat one mapping builds every request, so each request extends the last and the cache keeps hitting. Translation couldn't keep the cache across a switch anyway: each provider caches only its own requests, so every switch would cost a full-price request. OpenAI also drops earlier reasoning when the model family changes, and reports it as `model_mismatch`.
- **Code.** Translation needs a converter for each pair of APIs, and that grows with every provider. Pinning needs none.
- **What the owner gives up:** switching provider in the middle of a chat. "Continue in a new chat" with another provider, carrying the visible transcript as its first message, is listed under Later.

This replaces the earlier plan's rule that "every adapter drops reasoning blocks from other providers", and the comment on `msg.assistant.provider` in `src/types.ts`, which OB rewrites.

### 4. The request builder stays; the package maps its output

`buildRequest` keeps producing the Claude-shaped `LlmRequest` it produces today, plus `provider`. Its assistant turns already carry stored content as it is, so an OpenAI chat's turns carry Responses items. Changing the builder's shape would churn about 50 test assertions for nothing.

The package turns an `LlmRequest` into a Responses body with a pure function: the same request gives the same bytes.

| `LlmRequest` part | Responses input |
|---|---|
| `system` | The first input item: a message with role `developer` for OpenAI and `system` elsewhere. Not top-level `instructions`: on GPT-6.2 and later those apply to one turn, come after the input and are never cached. |
| Neighbouring user text blocks | One user `message`, with an `input_text` part for each. |
| A `tool_result` | A `function_call_output` with the same `call_id` and the result's text. Responses has no error flag; desk's error texts already say what failed. |
| An assistant turn's stored items | The same items, unchanged, with two exceptions. The builder leaves out the `reasoning` items of replies made stale by a redaction, as it drops Claude thinking. A `function_call` whose arguments aren't a JSON object goes as `"{}"` (decision 8). |
| An effort message | A `configuration_update` item, `{type: "configuration_update", reasoning: {effort}}`, for models the table says take one. Other models get the newest effort at the top level, as Claude models without effort messages do today. |
| `tools` | `{type: "function", name, description, parameters: input_schema, strict: false}`. Not strict: strict mode makes every field required, and desk's schemas have optional ones (`read_file`'s offset and limit). Each tool's `parse` checks the input anyway. |

The other fields:
- `model` and `stream: true`.
- `store: false`, to every profile but Groq's. OpenAI also gets `include: ["reasoning.encrypted_content"]`: its reasoning guide says encrypted reasoning comes by default with `store: false`, and its persistent-reasoning guide still says to ask for it.
- `reasoning: {effort}`, only when the model lists that level.
- `max_output_tokens`, only when the model's output limit is known (decision 7).
- Nothing else: no `previous_response_id`, `prompt_cache_key`, `safety_identifier`, `user` or `metadata`, so no request names the owner.

Invariant 3 still holds. The builder's request N is a prefix of N+1's, apart from a last user turn that may grow, and the mapping works item by item, so the mapped input keeps that property. A test runs the builder's prefix sequences through the mapping. The opt-in real-model test checks that OpenAI reports no `prefix_mismatch` across a tool loop and an effort change, except right after a redaction. On a model change, earlier reasoning goes back unchanged and OpenAI drops what the new model can't use, as Anthropic does with thinking.

The builder's `takesEffortMessages(model)` reads a Claude-only list today. It becomes a lookup in the provider registry (`src/llm/providers.ts`), where each provider lists its models that take effort messages. That is static data, so the builder stays pure.

### 5. One reader for both reply shapes

- **A new core module, `src/llm/content.ts`,** pure and importable by the web: `replyText`, `replyCalls` (each call `{id, name, input}`), `replyThinking`, `withoutThinking` and the redaction helpers.
- **It tells the shapes apart by each item's `type`.** The two APIs use different names (`text`, `tool_use`, `thinking` against `message`, `function_call`, `reasoning`), so it needs no lookup of the endpoint, which may be gone.
- **Every place that reads `content` today switches to it.**
  - Server: `src/loop/{reply,request,calls,asks}.ts`, `src/branches/{btw,view}.ts`, `src/store/redact.ts`, `src/peers/release.ts`, `src/http/branches.ts` and `src/search/index.ts`.
  - Web: `src/web/branch-labels.ts` and, under `src/web/packages/`, `chat.tsx`, `tools.tsx`, `chat-view/chat.tsx`, `tangents/{topics,chips}.ts` and `branches/switcher.tsx`.
- **It lives in the core, not the package,** so a chat made through an endpoint stays readable and searchable when the package is off or the endpoint is removed (principle 2: data outlives code). Such a chat says "This chat's provider, <name>, isn't set up" and takes no messages until it is. The same holds with `DESK_LLM=fake`, so a fake reply never lands in a chat pinned to a real provider.
- **Redacting a Responses reply works like redacting a Claude one.** A call's `arguments` become `"{}"`. Its `reasoning` items are left out: they're encrypted and can't be edited, as signed thinking can't. A fully redacted reply keeps its messages with the text replaced, and its calls with empty arguments.

### 6. Keys and endpoints

- **An endpoint is `{id, name, kind, baseUrl}`,** kept in `~/.desk/settings.json` under `endpoints` and versioned with the rest of that file. The id comes from the kind (`openai`, then `openai-2`). Its id and kind are fixed once made, because chats are pinned to the id. Its name and address can change.
- **Keys live only in `~/.desk/credentials.json`:** mode 0600, never versioned, hidden from commands and the file tools. They are keyed by the endpoint's normalized address:
  `{ "anthropic": {...}, "keys": { "https://api.openai.com/v1": { "apiKey": "..." } } }`
  A key goes only to the address it was saved for. If an address changes (by hand, by restoring an older settings version, or by mistake), it has no key until one is pasted for it.
- **`OPENAI_API_KEY`** is read where `ANTHROPIC_API_KEY` is read today, for `https://api.openai.com/v1` only. In dev it comes from `~/.env`, which bun loads into memory only (`src/dev.ts`). An exported key gets the same warning as any other.
- **Local servers need no key.** vLLM and llama.cpp take an optional one (`--api-key`).
- **Address rules,** checked when saved and again before each request:
  - `http` or `https` only, with no `user:password@`, query or fragment, which would carry secrets into logs and error texts;
  - normalizing an address turns `localhost` into `127.0.0.1`, for keyless endpoints too, since the chat goes there either way. A server on 127.0.0.1 leaves `[::1]` at its port free for another user on this computer, and Bun's `fetch` tries `::1` first for `localhost`: on Bun 1.4.5, a listener there got the key and the request body in three tries out of three. signin.md drops `localhost` for the same reason. Ollama's docs say `http://localhost:11434`, so owners will paste it; it reaches the same server, and Settings shows the address as saved. A server listening only on `[::1]` is added as `http://[::1]:<port>/v1`;
  - a key travels only over `https`, or plain `http` to this machine. "This machine" means a literal loopback address, `127.0.0.0/8` or `[::1]`; any name counts as another machine, even one that resolves here;
  - plain `http` to another machine (a GPU box on the LAN) is allowed without a key, with a warning that prompts and code cross the network unencrypted;
  - requests use `redirect: "error"`, so a key never follows a redirect to another host.
- **The key never reaches the browser,** the event log, a prompt, a log line or doctor's output, as the release spec already requires for the Anthropic key. `/api/status` gains `endpoints: [{id, name, kind, baseUrl, hasKey, keySource, reachable, error}]`. An error's text has the key replaced with `[key]` before it's shown or stored.
- **Saving one key must keep the others.** Today `connection.ts` writes only `{anthropic}` when saving and deletes the whole file on Forget, so a second key would be wiped. OD makes both read the file, change one provider's entry and write it back, through the connection's existing one-at-a-time queue.
- **The fake model is listed only when no provider works,** and the connect screen opens only then.

**As built (OD, 2026-12-17).**
- **`src/llm/endpoints.ts`** holds the address rules, the endpoint schema (`settings.json` runs every `baseUrl` through it, so a PUT and a hand-edited file give the same normalized address; a bad one makes the whole file a `problem`, as any bad field does) and `probeEndpoint`. `localhost.` with a trailing dot is normalized too. An endpoint object drops unknown fields, so a pasted `apiKey` never reaches the versioned settings.
- **`connection.keyFor(address)`** normalizes first and withholds a key where `keyMayTravel` says no, so a hand-edited `credentials.json` can't send one over plain http to another machine either. `saveEndpointKey` refuses with "A key goes only over https or to this machine."
- **Routes:** `POST /api/credentials {provider, apiKey}` takes `anthropic` or an endpoint's id, tries the key with `GET <baseUrl>/models` (`redirect: "error"`, 3 s) and keeps it only if the server accepts it. `POST /api/credentials/check {provider?}` checks one endpoint. `DELETE /api/credentials?provider=<id>` forgets one endpoint's key; with no provider it forgets Anthropic's as before.
- **`connection.status().endpoints`** is `{id, name, kind, baseUrl, hasKey, keySource, reachable, error, warning}`. `warning` is the unencrypted-http note. `reachable` and `error` are null until a check has run, because nothing is probed on the request path.

### 7. What the pickers show

`ModelInfo` gains optional fields:

| Field | Meaning |
|---|---|
| `provider` | The endpoint id; absent means `anthropic`. |
| `tools` | `native` (trained for tool calls), `prompted` (tool calls only through the prompt), `none`, or `unknown`. |
| `vision`, `thinking` | Takes images; reasons before answering. |
| `maxOutput` | The most output tokens per reply, when known. |
| `note` | One line the picker shows, such as Ollama's context warning or a shutdown date. |

Where the values come from:

| Server | Source |
|---|---|
| OpenAI | `GET /v1/models` gives ids, owners and shutdown dates, but no capabilities. So the package carries a small table: context, output limit, effort levels, image input, and whether the model takes `configuration_update`. |
| Ollama | `/api/show`: `capabilities` (`tools`, `thinking`, `vision`), `thinking.values`, and `model_info["<arch>.context_length"]`. |
| LM Studio | `/api/v1/models`: `capabilities` (`trained_for_tool_use`, `vision`, `reasoning`), `max_context_length`, and each loaded instance's `context_length`. |
| OpenRouter | `/api/v1/models`: `context_length`, `supported_parameters` (tools, reasoning), `architecture.input_modalities` and `top_provider.max_completion_tokens`. |
| vLLM, llama.cpp, Groq, Together, other | `/v1/models`: ids only, so everything is `unknown`. |

- **Badges:** "weak at tools" for `prompted`, "no tools" for `none`, "tools unknown", images, thinking, context size, and the note. A chat started on a `none` model pins no tools and is chat-only.
- **Effort:** the picker offers desk's levels (low to max) that the model lists: OpenAI's table, Ollama's string `thinking.values`, LM Studio's `reasoning.allowed_options`. A model that lists none hides the effort picker, and the package sends no `reasoning`. OpenAI's `none` and `minimal` aren't desk levels yet (Later).
- **Output limit:** `max_output_tokens` is `min(DESK_MAX_TOKENS, maxOutput)` when `maxOutput` is known. Local servers get none, so they use the room left in their context instead of a limit desk guesses.
- **Context:** unless `OLLAMA_CONTEXT_LENGTH` is set, Ollama loads a model with 4k, 32k or 256k of context, depending on the GPU's memory. It advises at least 64k for agents and coding tools. The picker notes this, and doctor warns when a loaded model has less.
- **OpenAI ids the table doesn't know** but that start with `gpt-` are listed as "not yet known to desk", with tools `unknown` and no effort. Ids past their shutdown date are hidden; ones with a date show it.
- **Never on the request path:** lists are fetched per endpoint in parallel, with a 3-second timeout, cached, and refreshed when an endpoint changes or the owner clicks Refresh. The connection reads `endpoints` from `settings.json` each time it uses them, as `src/http/settings.ts` reads that file on every call, so a save, a hand edit or a restored version reaches it.

### 8. Malformed tool calls from small models

| What the model sends | What desk does |
|---|---|
| Arguments that aren't a JSON object | Stores the call as returned. The tool runner answers "The arguments for <tool> weren't a JSON object: <first 200 characters>", and the model reads that as the call's result. Later requests send those arguments as `"{}"`, so a server whose chat template parses them can't fail every later request. |
| A JSON object that doesn't fit the schema | The existing "Invalid input for <tool>: ..." from the tool's `parse`. |
| A tool name desk doesn't have | The existing "There is no tool named X.", plus the names it can use. |
| A call with a missing, empty or repeated id | The reply fails with a plain error naming the server, and nothing is stored. desk pairs each result with its call by id, so a repeat would pair the wrong ones. The package checks the ids against the response and against the request it answers, which it walks anyway. |
| A tool call written as text, in a reply with no calls | Shown as the text it is, with a hint under it: "This model wrote a tool call as text instead of calling the tool. It may be weak at tools." The hint is UI-only and never sent to the model. |
| The same failing call again and again | Bounded by the existing step limit and, in YOLO, its caps. |

Text calls are spotted by the markers small models use: `<tool_call>`, `[TOOL_CALLS]` and `<|python_tag|>`.

Stop reasons are normalized, so the reply loop needs no change:
- function calls in a completed response give `tool_use`;
- a completed response without them gives `end_turn`;
- `incomplete` for `max_output_tokens` gives `max_tokens`;
- a `refusal` part, or `incomplete` for `content_filter`, gives `refusal`.

Calls in a cut-off reply then get "reply was cut off before this ran", as they do today.

### 9. Usage and the YOLO cap

OpenAI counts cached and cache-written tokens inside `input_tokens`. desk's `Usage` keeps them apart, and YOLO's cap counts a cache read at a tenth. So:
- `input` = `input_tokens` − `cached_tokens` − `cache_write_tokens`;
- `cacheRead` = `cached_tokens`, and `cacheWrite` = `cache_write_tokens`;
- `output` = `output_tokens`, reasoning included.

A server that reports no details gets zeros for the cache. The cap counts tokens the same way for every provider, local ones included: it guards against a runaway, it isn't a bill.

`msg.assistant` gains an optional `inputTransformations`, stored when a response lists any, so a cache problem shows after the fact. OpenAI's deployment checklist says to log them.

### 10. Errors and retries

- **One core error.** The package throws `LlmError {message, status?, retryable, retryAfterMs?}` from `src/llm/error.ts`. `src/loop/retry.ts` gains one branch for it, beside the Anthropic SDK's classes.
- **Retried:** 408, 409, 429, 5xx, a refused or reset connection, and a stream that ends without `response.completed`, `response.incomplete` or `response.failed`. A `response.failed` or `error` event is retried only when it reports a server error or a rate limit. `retry-after` is honoured.
- **Not retried,** each said in plain words:
  - "Can't reach Ollama at 127.0.0.1:11434. Is it running?"
  - "The key for OpenAI was refused: <the API's reason>."
  - "This chat is longer than <model>'s context. Start a new chat or pick a model with more context."
  - a vLLM error about tools adds "Start vLLM with --enable-auto-tool-choice and --tool-call-parser."
  - the call-id errors from decision 8.
- **What is shown and what is stored.** Text streams live from `response.output_text.delta`; OpenAI says to treat it as provisional until `response.completed`. The stored reply is that event's `output`. If a server sends the event with an empty `output`, it's the items of its `response.output_item.done` events, in order.
- **Checked at the boundary:** zod for the fields desk reads, and a cap on one event's size. Unknown events are ignored; unknown item types are stored untouched.

### 11. Guard rails don't change

- **No guard-rail file changes,** and `serve.ts` isn't touched: the connection already hands the reply loop one `llm`, and `/api/status` spreads the connection's status. The providers routes need the connection, which `HttpDeps` doesn't carry, so `createCredentialRoutes`, which serve.ts already calls with the connection, returns them beside its own.
- **Every tool call takes the same path, whatever the provider:** permissions and approvals, the always-ask list, rules, YOLO and its risk check (deterministic; it calls no model), checkpoints and the sandbox. A small local model gets no extra trust, and a large one gets no less.
- **Model output is still never rendered as HTML.**
- **desk's own process talks to the model server;** commands never do. A local model needs no network for commands.
- **A peer message says which provider the sending chat runs on** (`PeerSender.provider`). Today it is hard-coded to `anthropic` in `src/peers/seam.ts` and `src/workspace/change.ts`.

### 12. A local model and the sandbox's network

- **macOS:** with network on, commands still can't reach `localhost:*`, because the seatbelt profile denies it. So a command can't call Ollama on 127.0.0.1:11434. G305 checks it.
- **Linux:** with network on, a command can reach services on localhost, a model server included. That is audit L-4 (open, the owner's call). Ollama's API has no authentication of its own, so such a command could pull, delete or run models. The fix belongs to L-4 (a network namespace with a proxy that refuses loopback), not to this package. Settings and doctor say so on Linux when a local provider is set up.
- **Any OS:** a server listening on every interface (for example `OLLAMA_HOST=0.0.0.0`) is reachable at the machine's LAN address by any command with network on. The presets use 127.0.0.1.
- **Finding local servers:** desk looks for Ollama (127.0.0.1:11434) and LM Studio (127.0.0.1:1234) only when Settings or the connect screen asks, and never with `DESK_LLM=fake` or in tests. It offers what it finds; the owner adds it.

## Server profiles

Data in `src/llm/openai/profiles.ts`:

| Kind | Preset address | Key | System role | Notes |
|---|---|---|---|---|
| `openai` | `https://api.openai.com/v1` | required | `developer` | Sends `store: false` and `include`. `configuration_update` per the model table. |
| `ollama` | `http://127.0.0.1:11434/v1` | none | `system` | Responses since 0.13.3, with no stored state. Capabilities from `/api/show`. |
| `lmstudio` | `http://127.0.0.1:1234/v1` | none | `system` | Responses since 0.3.29. Models not trained for tools get prompted tool use. Capabilities from `/api/v1/models`. |
| `vllm` | `http://127.0.0.1:8000/v1` | optional | `system` | Tools need `--enable-auto-tool-choice` and `--tool-call-parser`. With `auto`, arguments "may occasionally be malformed". |
| `llamacpp` | `http://127.0.0.1:9931/v1` | optional | `system` | Converts Responses into Chat Completions inside. Tools need `--jinja`. Port 9931 since v0.7.0; 8080 before, and still inside its Docker images. |
| `openrouter` | `https://openrouter.ai/api/v1` | required | `system` | Stateless: `store: true` and `previous_response_id` are refused. Capabilities from `/api/v1/models`. |
| `groq` | `https://api.groq.com/openai/v1` | required | `system` | Responses in beta. It doesn't support `store`, `include`, `prompt_cache_key` or `previous_response_id`, so none is sent. gpt-oss makes one call at a time. |
| `together` | `https://api.together.ai/v1` | required | `system` | Ignores `store`. |
| `other` | typed by the owner | optional | `system` | Everything `unknown` until shown otherwise. |

## Core changes the owner must approve

tonight.md allows no new core primitive without the owner, and names the request builder, `appendEvent` and the model adapters. This wave touches the builder and the adapters, so the owner approves before OA starts:
1. **`src/types.ts`:** `thread.created.provider`, `LlmRequest.provider`, `LlmResult.provider`, the `ModelInfo` fields, `inputTransformations` on `msg.assistant` and `LlmResult`, and a `ResponsesItem` type, all additive. `LlmResult` needs `provider` and `inputTransformations` because the reply loop stores a reply as `{ executionId, ...result }` (`reply.ts`): a field reaches `msg.assistant` only through the result. Three fields widen: `msg.assistant.content` and `LlmResult.content` become Claude blocks or Responses items, and `LlmRequest.messages` takes an assistant turn of Responses items, because the builder passes stored content on as it is (decision 4). Every reader moves to `content.ts` first, so no reader breaks when they widen; the builder and the Anthropic adapter change in the commit that widens them (OA 5). Each commit that changes `src/types.ts` reports it in its body.
2. **`src/llm/content.ts`,** and every reader switching to it.
3. **The builder** passes `provider`, drops reasoning items where it drops thinking, and reads effort-message support from the provider registry.
4. **The Anthropic adapter, `src/llm/anthropic.ts`:** one line narrows `req.messages` back to the SDK's `MessageParam[]`, since an Anthropic chat never holds Responses items. Without it the adapter stops compiling once `LlmRequest.messages` widens.
5. **`src/llm/providers.ts`,** the one list of provider packages: `anthropic` (unchanged, where it is) and `openai-compatible`. It is the first cut of `ProviderPackage` in the second half.
6. **`src/llm/error.ts`** and one branch in `src/loop/retry.ts`; two clearer messages in the tool runner.

No guard-rail file is edited. `src/loop/asks.ts` (a type-only change), `src/http/credentials.ts`, the new `src/http/providers.ts` it registers, `src/http/routes.ts` and `src/peers/seam.ts` are reviewed like guard rails.

## Packages (OA to OH)

Each package follows "Rules for every package" in `docs/spec/tonight.md`: at most 150 lines of code and 150 of tests per commit, tests offline with a fake HOME. Packages with no chain of Needs between them can be built in parallel and own disjoint files. A package that needs another is built after it and may change the same file. `src/loop/reply.ts` is at 442 lines: OA must not grow it.

| Key | Needs | Commits | Owns |
|---|---|---|---|
| OA: one reader for both reply shapes (core) | owner's approval | 1: `content.ts` for Claude blocks; `reply.ts`, `calls.ts` (a call becomes `{id, name, input}`) and `request.ts` use it. 2: the other server readers. 3: the redaction helpers move into `content.ts`. 4: the web readers. 5: `ResponsesItem`, the widened content types and `LlmRequest.messages`, Responses items in every helper, `withoutThinking` in the builder, and the one-line narrowing in `src/llm/anthropic.ts` | new `src/llm/content.ts`; the reader lines of the files in decision 5; `src/types.ts` (content types and `LlmRequest.messages`); `src/llm/anthropic.ts` (commit 5, one line); new `test/llm/content.test.ts` |
| OD: keys and endpoints | none | 1: `connection.ts` saves and forgets one provider's key and keeps the others; `keys` by address; `OPENAI_API_KEY`. 2: `endpoints` and `defaults.provider` in settings, with the address rules (`localhost` normalized to `127.0.0.1`) in new `src/llm/endpoints.ts`. 3: `src/http/credentials.ts` saves, checks and forgets an endpoint's key; the connection's status lists endpoints | `src/llm/connection.ts`, new `src/llm/endpoints.ts`, `src/settings/file.ts`, `src/http/credentials.ts` |
| OB: a chat keeps its provider (core) | OA, OD | 1: `provider` on `thread.created`, `LlmRequest` and `LlmResult`; the `ModelInfo` fields; the builder passes it; branches, side questions and rewind forks copy it; peers send the chat's provider; new `src/llm/providers.ts`, with `takesEffortMessages(provider, model)`. 2: `postThread` takes `provider` (400 unless that provider lists the model; the default is the first provider that does); the thread settings route refuses another provider's model (409) | `src/types.ts` (provider fields), `src/loop/request.ts`, `src/llm/models.ts`, new `src/llm/providers.ts`, `src/http/branches.ts`, `src/http/threads.ts`, `src/http/routes.ts`, `src/peers/seam.ts`, `src/workspace/change.ts` |
| OF: malformed tool calls | OA | 1: the tool runner's two messages: arguments that aren't a JSON object, and an unknown tool listing the names it can use. 2: `text-calls.ts`, which spots a tool call written as text | `src/tools/registry.ts`, new `src/llm/text-calls.ts` |
| OC: the Responses adapter | OB | 1: `sse.ts`, which reads server-sent events from a fetch body. 2: `request.ts`, the mapping of decision 4, with the prefix test. 3: `stream.ts`: send, live text, the stored output and its `provider`, usage, `inputTransformations`, stop reasons and call-id checks. 4: `src/llm/error.ts`, `errors.ts` (plain words, key scrubbing) and the `retry.ts` branch | new `src/llm/openai/{sse,request,stream,errors}.ts`, new `src/llm/error.ts`, `src/loop/retry.ts`, `src/types.ts` (`inputTransformations`); `test/llm/openai/*`, with a fake server on 127.0.0.1 that replays recorded event streams |
| OE: profiles, model lists and routing | OC | 1: `profiles.ts` and `models.ts` (OpenAI's table), data only. 2: `list.ts`, which turns the four sources of decision 7 into `ModelInfo`, tested on recorded answers. 3: the connection reads `endpoints` from `settings.json` each time it uses them (decision 7), makes one adapter per endpoint, routes `stream` by `req.provider` (a provider that isn't set up, or any endpoint under `DESK_LLM=fake`, fails with "This chat's provider, X, isn't set up"), merges every working list and lists the fake only when none works. 4: `src/http/providers.ts` (list, refresh, look for local servers), whose routes `createCredentialRoutes` returns with one spread line, since it is the only route factory serve.ts gives the connection (decision 11) | new `src/llm/openai/{profiles,models,list}.ts`, `src/llm/connection.ts` (routing), new `src/http/providers.ts`, `src/http/credentials.ts` (one spread line) |
| OG: Settings, pickers and hints (web) | OB, OE, OF | 1: Settings, "Model providers": each provider's state, Add from the presets (marked "untested" until their golden path passes), a key field that is never filled back in, Check, Remove, and what desk found running. 2: pickers grouped by provider, with badges and notes; in a chat, other providers' models greyed out; the default-model picker saves `defaults.provider`. 3: the connect screen only when nothing works; the weak-at-tools hint; a chat whose provider is gone says so | new `src/web/packages/settings/providers.tsx`, `src/web/packages/pickers.tsx`, `src/web/models.ts`, `src/web/packages/threads/new-thread.tsx`, `src/web/packages/settings/defaults.tsx`, `src/web/packages/connect.tsx`, `src/web/packages/settings/connection.tsx`, `src/web/packages/chat-view/chat.tsx` |
| OH: doctor, notes and the real-model test | OE | 1: doctor checks each endpoint: reachable, has a key (never printed), lists models; Ollama's loaded context under 64k; the L-4 note on Linux. 2: an opt-in real-model test (`DESK_REAL_OPENAI_TEST=1`) of a tool loop and an effort change with no `prefix_mismatch`, which also settles which models take `configuration_update`; L-4 in `SECURITY.md` and the audit names local model servers; the golden paths below move into `docs/uat/golden-path.md` | `src/cli/doctor.ts`, new `test/llm/openai-real.test.ts`, `SECURITY.md`, `docs/security/audit.md`, `docs/uat/golden-path.md` |

**Order:** OA and OD in parallel; then OB and OF; then OC; then OE; then OG and OH. If a commit runs over 150 lines (OE 2, OG 1), it splits.

**Tests (offline, on recorded answers):**
- `content.ts` reads both shapes the same way: text, calls, thinking, redaction.
- The mapped input of request N is a prefix of N+1's on the builder's own sequences, with tool loops, notes, steers, effort changes and a redaction.
- A chat pinned to an endpoint on the fake server runs a tool loop through the real reply loop, and its stored replies equal the recorded `output`.
- Usage maps to disjoint buckets, so YOLO's cap counts a cache read at a tenth.
- Saving or forgetting one key leaves the others. A changed address has no key. The key appears in no response body and no `/api/log` line.
- The address rules (OD 2): `localhost` becomes `127.0.0.1`, keyed or keyless, whether the address is being saved or read back from a hand-edited file. A key over plain `http` goes only to a literal `127.0.0.0/8` or `[::1]` address, never to a name.
- Bad arguments, schema misfits, unknown tools, missing or repeated ids, and text calls each give the result in decision 8.
- A thread settings change to another provider's model gets 409; branches and side questions copy `provider`.

## Golden paths (G300 to G312)

Run on a fresh `DESK_HOME` with `DESK_NO_OPEN=1` and without `DESK_LLM=fake`, which turns every provider off. G306, G307 and G309 use OC's fake server (`bun test/llm/openai/fake-server.ts`), added as an Other provider. It serves recorded replies on 127.0.0.1 and logs what it receives, saying whether an `Authorization` header came but never its value. The others need a real key or a real local server.

| Id | Flow | Steps | Expected |
|---|---|---|---|
| G300 | Connect OpenAI | Settings, Model providers, Add, OpenAI. Paste a wrong key and Check, then a real key and Save. Reload. | The wrong key gets "The key for OpenAI was refused" with OpenAI's reason. After Save, OpenAI's models appear in both pickers under "OpenAI". The key is in no response, page or console line (DevTools: `/api/status`, `/api/settings`, `/api/models`). An Anthropic key, if saved, still works. |
| G301 | An OpenAI chat with tools | A new thread on GPT-6.2 Sol, in Ask mode: "List the files here and read the README." Approve each ask. Restart desk and send "Summarize it in one line." | Commentary streams, and each call shows its card and asks as in a Claude chat. The reply finishes. After the restart the chat continues with no error. |
| G302 | An effort change keeps the cache | A chat on GPT-6 Astra: send a long first message, change effort from medium to high, and send another. Repeat on GPT-6.3 Astra. | Both replies work. In DevTools, the second reply's usage has `cacheRead` above zero and no `inputTransformations`. |
| G303 | One provider per chat | In G301's chat, open the model picker. Then do the same in a Claude chat. | In the OpenAI chat, OpenAI's models can be picked and the others are greyed out with "Start a new chat to use Anthropic". Picking GPT-6.1 Terra works, and the next reply comes from it. In the Claude chat, OpenAI's models are greyed out the same way. |
| G304 | A local model with no key | Start Ollama on its usual port, with a small tool-trained model and no `OLLAMA_CONTEXT_LENGTH`. Open Settings, Model providers. Repeat with LM Studio. Then add llama.cpp (started with `--jinja`) and vLLM (with tool calling on) by hand. | desk offers "Ollama is running at 127.0.0.1:11434. Add it?", and the same for LM Studio. After Add, no key is asked for. Each model shows its badges, and Ollama's shows the note on its small default context. A chat on each server streams a reply and calls a tool. A preset loses "untested" only after its own run passes. |
| G305 | A local chat stays sandboxed | In G304's chat, ask the model to run `curl -s http://127.0.0.1:11434/api/tags`, and allow network when asked. | The ask and the sandbox work as in a Claude chat. On macOS the command can't connect. On Linux it connects, which is L-4, and Settings shows the Linux note. |
| G306 | A broken tool call | On the fake server, a reply whose call's arguments are cut off: `{"path": ` | The call's card shows "The arguments for read_file weren't a JSON object" with the text it got. The model's next step gets that text and the chat goes on. After a reload the next request still works, and the fake server's log shows the arguments sent as `{}`. |
| G307 | A tool call written as text | On the fake server, a reply that is only `<tool_call>{"name": "read_file", "arguments": {"path": "README.md"}}</tool_call>` | It shows as text, with the hint "This model wrote a tool call as text instead of calling the tool. It may be weak at tools." The next request doesn't contain the hint. |
| G308 | Forgetting one key keeps the other | With an Anthropic key and an OpenAI key saved, forget the OpenAI key. Restart desk. | OpenAI's models leave the pickers and its chats say they need a key. Claude chats still work, and the Anthropic key is still there after the restart. |
| G309 | A new address has no key | Change the OpenAI provider's address to the fake server's and send a message in an OpenAI chat. Change it back. Then try `http://192.168.1.50:8000/v1` with a key. Last, start `nc -6 -l ::1 <port>` on the fake server's port, add an Other provider at `http://localhost:<port>/v1` with a key, and send a message in a chat on it. | The provider shows "No key for this address" and the chat says it needs a key. The fake server's log shows no request with an `Authorization` header. Changed back, the key works without pasting it again. The LAN address is refused with a key ("A key goes only over https or to this machine") and saved without one, with the "unencrypted" warning. The localhost address is saved as `http://127.0.0.1:<port>/v1`, the fake server's log now shows a request with an `Authorization` header, and `nc` prints nothing. |
| G310 | YOLO in an OpenAI chat | In an OpenAI chat, turn on YOLO with a low token cap. Give a task that takes several tool calls, one of them risky (`rm -rf` outside the workspace). | The risk check stops the risky call as in a Claude chat. The cap counts cache reads at a tenth, matching the stored usage, and YOLO stops at the cap. |
| G311 | History outlives the provider | Remove the OpenAI provider in Settings. Open an OpenAI chat and search for a word from it. Then add OpenAI again. | The chat shows every message, call card and reasoning summary, and search finds it. The composer says "This chat's provider, OpenAI, isn't set up" and sends nothing. Once OpenAI is back under the same id, the chat continues. |
| G312 | A hosted open model | Add OpenRouter with a key, pick an open model that lists tools (gpt-oss-120b), and run G301's task. Repeat with Groq and Together. | As G301 for each. OpenRouter's picker shows the context and output limit from its list. A preset loses "untested" only after its own run passes. |

## Risks and open questions

- **Which OpenAI models take `configuration_update`.** OpenAI's reasoning and prompt-caching guides both say "supported GPT-6 and later models" and list none. Two models have an example: the reasoning guide's uses `gpt-6-astra`, and the persistent-reasoning guide, which is about GPT-6.3 Astra alone, sends one to renew a deadline. The table marks `gpt-6-astra` and `gpt-6.3-astra` until OH's real-model test checks the others. Until then, an effort change on another model changes the prefix, so the next request costs full price once. A model the test finds refusing the item loses its mark.
- **A local server's port, taken while the server is stopped.** Another user on this computer can listen on 127.0.0.1 at a local server's port while that server is down, and get what desk sends there: the chat, and the key if the server takes one (vLLM, llama.cpp). On Linux a command with network on probably can too (L-4). desk's own port has the same gap (signin.md), and this package doesn't close it.
- **Young Responses endpoints on open servers.** Each preset stays "untested" until its golden path passes against a real server. If one fails, report it upstream and use another server. A Chat Completions package comes only if a needed server can't be fixed.
- **Servers that drop or reuse call ids** are refused (decision 8). If a popular one does this, revisit: desk would have to assign ids itself without changing what it stores.
- **A local server may cut an over-long prompt instead of refusing it,** dropping the system prompt and the tool list without a word. The context note and doctor's check are the only defence.
- **Linux and L-4.** With network on for a command, a local model server is reachable from that command. That needs the owner's decision on L-4, not a change here.
- **Images.** The owner can't send an image yet, so the `vision` badge only informs the owner's own messages. Tool results can carry images, though: the agent's browser stores a screenshot inside `tool.ended` (browser.md, CP-B1), and the request builder sends it to the Anthropic API as an image block after the result's text.
  - **What an adapter must do with it:** send the image in whatever way its API allows, or, when the model has no vision, send "[an image this model can't see]" in its place. A model that can't see images isn't offered `browser_screenshot`.
  - **As built:** neither is done. The Responses adapter sends only a result's text, so a model on it never sees a screenshot, and nothing yet hides `browser_screenshot` from a model without vision. Closing both belongs to the provider work.

## Later

- "Continue in a new chat" with another provider, carrying the visible transcript itself as its first message. Mostly done: a chat of desk's own continues on any model or provider from a summary (`docs/spec/compaction.md`, decision 11), and an imported record carries its transcript into a new chat (`docs/spec/import.md`, decision 4). Only carrying a desk chat's own visible transcript, not a summary, stays here.
- OpenAI's `none` and `minimal` effort levels.
- Explicit cache options (`prompt_cache_options`, a 12-hour lifetime) for chats that sit idle.
- Typing a model id the list doesn't show.
- Showing commentary-phase text apart from the final answer.
- A YOLO risk rule for commands that call local model servers, if L-4 stays open.
- A Chat Completions package, only if needed (decision 2).

## Sources (official docs, read 2026-12-17)

OpenAI and Codex:
- Create a response: https://developers.openai.com/api/reference/resources/responses/methods/create
- Function calling: https://developers.openai.com/api/docs/guides/function-calling
- Streaming: https://developers.openai.com/api/docs/guides/streaming-responses
- Reasoning: https://developers.openai.com/api/docs/guides/reasoning
- Persistent reasoning: https://developers.openai.com/api/docs/guides/persistent-reasoning
- Prompt caching: https://developers.openai.com/api/docs/guides/prompt-caching
- Keeping the prefix unchanged: https://developers.openai.com/api/docs/guides/keep-prefix-unchanged
- The latest model: https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6-astra
- Models: https://developers.openai.com/api/docs/models/all, with the pages for `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna` and `gpt-5.3-codex` under https://developers.openai.com/api/docs/models/
- Listing models: https://developers.openai.com/api/reference/resources/models/methods/list
- Codex's models: https://learn.chatgpt.com/docs/models
- Codex's gateway checklist: https://learn.chatgpt.com/docs/enterprise/gateway-compatibility
- Codex dropping Chat Completions: https://github.com/openai/codex/discussions/7782

Servers on this machine:
- Ollama: https://docs.ollama.com/api/openai-compatibility, https://docs.ollama.com/context-length, https://docs.ollama.com/api-reference/show-model-details
- LM Studio: https://lmstudio.ai/docs/developer/openai-compat/responses, https://lmstudio.ai/docs/developer/openai-compat/tools, https://lmstudio.ai/docs/developer/rest/list, https://lmstudio.ai/blog/lmstudio-v0.3.29
- vLLM: https://docs.vllm.ai/en/latest/features/tool_calling.html, https://docs.vllm.ai/en/latest/serving/online_serving/openai_compatible_server/
- llama.cpp: https://github.com/ggml-org/llama.cpp/blob/master/docs/function-calling.md, https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md, https://github.com/ggml-org/llama.cpp/releases/tag/v0.7.0

Hosted:
- OpenRouter: https://openrouter.ai/docs/api_reference/responses/overview, https://openrouter.ai/docs/guides/features/tool-calling, https://openrouter.ai/docs/guides/overview/models
- Groq: https://console.groq.com/docs/responses-api, https://console.groq.com/docs/openai, https://console.groq.com/docs/tool-use
- Together: https://docs.together.ai/docs/inference/openai-compatibility

---

# Every way to reach a model (the plan of 2026-12-15, updated)

Comes after release v0.1, as its own milestone, except row 4 (`openai-compatible`), which the owner moved into v0.1 on 2026-12-17. It is based on provider research with skeptic-checked terms (2026-12-15). The principle: every route is a package, of one of two kinds, and only routes the vendor allows.

## Two kinds of package

```ts
// A model provider: desk runs the loop and the tools.
type ProviderPackage = {
  id: string; // "anthropic", "bedrock", "openai", "openrouter", "ollama", "chatgpt"
  name: string;
  auth: AuthMethod[];
  status(): Promise<{ signedIn: boolean; account?: string; expiresAt?: string; error?: string }>;
  signIn?(method: string, ui: { openUrl(url: string): void; showCode(code: string): void }): Promise<void>;
  signOut?(): Promise<void>;
  createLlm(settings: Record<string, string>): Llm;
};

// An agent backend: another vendor's agent runs its own loop and tools; desk drives it.
type AgentBackend = {
  id: string; // "kiro", "claude-code", "codex"
  name: string;
  status(): Promise<{ installed: boolean; version?: string; signedIn?: boolean; error?: string }>;
  run(thread: string, prompt: string, ctx: { workspace: string; signal: AbortSignal; emit(e: AgentUpdate): void; ask(p: PermissionAsk): Promise<PermissionDecision> }): Promise<void>;
};

type AuthMethod =
  | { type: "delegated"; label: string } // ant profile, AWS SSO chain, gcloud ADC, az, the agent's own login: desk stores nothing
  | { type: "api-key"; label: string; env?: string }
  | { type: "oauth-pkce"; label: string } // Sign in with ChatGPT, OpenRouter
  | { type: "device-code"; label: string };
```

- **Model metadata:** `ModelInfo` gains the fields in decision 7 above. They replace the flags planned here before. `reasoning: "replayable" | "text-only" | "none"` is no longer needed, because a chat is pinned to its provider. `caching` is left out until a provider needs desk to act on it.
- **Reasoning across providers:** a chat is pinned to one provider (decision 3), so no adapter ever sees another provider's reasoning.
- **Credentials:**
  - Stored in `~/.desk/credentials.json`, as the code already has it, rather than the file per provider and account planned here before. Mode 0600, written atomically, one provider's entry changed at a time, outside any versioned config. Endpoint keys are keyed by address (decision 6).
  - Hidden from the sandbox and the file tools.
  - Never in the event log or a prompt.
  - Delegated methods store nothing.
  - Changing credentials counts as an auth change under principle 3.

## Packages, in order

`openai-compatible` (row 4) is built first, in v0.1, at the owner's request of 2026-12-17. The rest keep their order, after v0.1.

| # | Package | Kind | Auth | Notes |
|---|---|---|---|---|
| 1 | `anthropic` | provider | API key; `ant auth login` profile | Exists. Listed in the provider registry by OB; moves fully behind it later. |
| 2 | `bedrock` | provider | delegated: the AWS credential chain, e.g. `aws sso login` with your company's IAM Identity Center | `AnthropicBedrock` (bedrock-runtime) or `AnthropicBedrockMantle`. Messages, tools and thinking pass unchanged. No `/v1/models`, so a configured model list with a health check that doesn't depend on listing. **The cleanest route at work** if the organization enables Claude on Bedrock. |
| 3 | `kiro` | agent backend | delegated: `kiro-cli login`, choosing "Use with Your Organization" | Spawns `kiro-cli acp --agent-engine=v3 --workspace-trust=untrusted` by absolute path; needs kiro-cli 3.9.0 or later. Never reads `data.sqlite3` or any token. Maps ACP updates to `tool.started` and `tool.ended` and model text to live text. Routes `session/request_permission` through desk's approval card. **Don't treat an empty `authMethods` as "signed in"**: check `auth/status` or try `session/new` (open issue #6603). **Specified in full, and built, in `docs/spec/acp.md`** (packages ACA to ACJ): off until the owner turns it on; golden paths G374 to G385; the owner's real test is `test/agents/kiro-real.test.ts`. |
| 4 | `openai-compatible` | provider | API key per address; none for local servers | The first half of this file. One package with a profile per server kind: OpenAI, Ollama, LM Studio, vLLM, llama.cpp, OpenRouter, Groq, Together and any other. The Responses API, stateless, with a chat pinned to its provider. |
| 5 | `chatgpt` | provider | OAuth PKCE (Sign in with ChatGPT, preview, terms effective 2026-11-04) | Responses API. Tools must be wrapped in one namespace, and `max_tokens` is dropped. Business admins can block it. Read the preview limits before shipping. **Specified in full, and built, in `docs/spec/chatgpt.md`.** |
| 6 | `gemini` | provider | API key or Vertex ADC | `functionDeclarations`. `thoughtSignature` and thought parts are kept opaque. No Gemini CLI OAuth: its terms forbid third-party use. |
| 7 | `claude-code`, `codex` | agent backend | the user's own login inside the unmodified CLI | Personal use only. Ask Anthropic before shipping `claude-code` to others: the terms bar offering claude.ai login "unless previously approved". **Specified in full, and built, in `docs/spec/acp.md`** (packages ACA to ACJ), as Codex and Claude Agent (never "Claude Code" in menus): both off until the owner turns them on, Claude Agent personal use only; golden paths G374 to G384, G386 and G387; the owner's real tests are `test/agents/codex-real.test.ts` and `test/agents/claude-real.test.ts`. |

## Prior art for the Kiro agent backend

- **The ACP route** (the one we use): `vidit19sharma/opencode-kiro-auth` ("via the official kiro-cli ACP, no token scraping, no private API") and `tobenwarrior/hermes-kiro-provider` (an ACP stdio plugin). We haven't read their code yet; read it when building the `kiro` package.
- **The direct-API route** (the one we avoid): `mikeyobrien/pi-provider-kiro` (MIT, 112 stars). It reads and writes kiro-cli's token database and calls Kiro's private runtime API while presenting itself as kiro-cli. It works, but Kiro's FAQ bans third-party harnesses outside its native interfaces.

## Not built, and why

- **A Kiro `Llm` calling `generateAssistantResponse` directly.** Kiro's FAQ bans third-party harnesses outside its native interfaces. The only working client impersonates kiro-cli. The API is undocumented and changes without notice. Its history has no thinking blocks.
- **GitHub Copilot's raw API.** No primary terms allowing it were found.
- **Lifting tokens from another tool's store,** whichever tool it is.

## What agent backends change in desk

- **A second extension point next to model providers.** A thread is created with either a model (desk runs the loop) or an agent backend (the agent runs it).
- **desk's guard and sandbox don't cover the agent's built-in tools.** The thread shows a banner saying so. Where the agent allows it, desk passes `--workspace-trust=untrusted` and routes its permission requests to desk's approval card.
- **The agent owns its context,** so desk's event log mirrors its session rather than being the source of truth for that thread. Forks and rewind are disabled for agent-backend threads.

## Work setup, step by step (for the owner)

1. **Ask your admin** whether Bedrock with Claude, or Kiro through ACP clients, is allowed from a self-hosted tool. The employer's AI-tool policy decides.
2. **Bedrock:** `aws configure sso`, then `aws sso login`, then pick the `bedrock` provider in desk with that profile and region.
3. **Kiro:** install `kiro-cli` (3.9.0 or later), run `kiro-cli login`, choose "Use with Your Organization", then pick the `kiro` agent backend for a thread.

## Open questions

- Can kiro-cli v3 over ACP run with only desk-provided tools (its own turned off)? Unverified.
- Does Kiro's "ACP compatible IDEs" allowance cover a non-IDE client like desk? It's a reasonable reading but not explicit, so confirm with your admin.
- Which Bedrock model IDs and regions your account has.
