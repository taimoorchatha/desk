# ChatGPT: chats billed to the owner's ChatGPT plan

Status: **built, 2026-12-18** (SWA to SWG merged; the owner's own sign-in with Plus, G373, is still to run). The owner asked "can i connect my codex to desk?", then "yeah i need that asap", chose "ChatGPT plan sign-in" and "start now". This is row 5 (`chatgpt`) of providers.md's later routes, brought forward. It is built as packages SWA to SWG. **SWD needs the owner's signed approval first** (a guard-rail change, below). SWA, SWB, SWC and SWE don't touch a guard rail and can start now.

The research used OpenAI's own pages only, read on 2026-12-18. Each fact below names its source; the list is at the end.

**Read first:** `docs/principles.md`, `CLAUDE.md`, `docs/spec/providers.md` (decisions 3, 4, 6, 10, 11 and the server profiles), `docs/spec/signin.md` ("The security line this keeps"), `src/http/guard.ts`, `src/http/setup.ts`, `src/http/credentials.ts`, `src/llm/connection.ts`, `src/llm/openai/*`, `src/web/packages/settings/providers.tsx`.

## What the owner gets

- **Settings, Model providers, Add, ChatGPT.** One button, **Continue with ChatGPT**. The browser goes to OpenAI, you pick your account and allow desk, and you land back in Settings, signed in.
- **Chats on ChatGPT's models with no API key.** Each reply uses your ChatGPT plan, with desk's tools, effort, YOLO and guard rails, as an OpenAI chat has them.
- **Sign out** in the same row. Your Anthropic and OpenAI keys are untouched.
- **Plain words when the plan says no:** the plan's limit for desk is used up, the plan or workspace doesn't allow it, or the sign-in has ended.

## What OpenAI allows (the facts)

### Third-party apps may do this, and desk needs no registration ahead of time

- **It is a real, documented route for apps like desk.** "ChatGPT plan usage is an optional capability within Sign in with ChatGPT." An open-source app "can request permission to use the user's ChatGPT plan for eligible Responses API requests" [S1]. At launch, plan usage is available to open-source projects, personal projects that run locally, and selected private apps [S2].
- **desk qualifies as a personal project that runs locally.** It is self-hosted, single-owner and Apache-2.0. Its GitHub repo is private today, so it is "a personal project that runs locally" rather than a published open-source one; both are named [S2]. A **paid or remotely hosted app** must fill in OpenAI's interest form first [S1, S2]. desk is neither.
- **Registration happens inside the first sign-in.** There is no form and no separate call. desk sends `client_id=dynamic_agent_client` with its name; the callback returns an issued `client_id` (`oaiapp_...`) that desk keeps. No client secret or partner API key is needed [S3]. Each issued client is "bound to the authenticated user and the workspace selected during registration" [S1]. The "Request a client ID" page, with its Platform dashboard review, is for commercial partners [S11].
- **So the owner does nothing at OpenAI beforehand.** desk never creates accounts or types credentials. The owner needs an eligible plan, clicks the button and signs in at OpenAI in their own browser.

### Who can use it

- **Plans.** The developer pages say "Eligible ChatGPT Plus and Pro users" [S2, S10]. The Help Center says Go, Plus, Pro and Business can use their plan in participating apps, and that open-source tools stay available to all ChatGPT users [S8]. Free, Enterprise and Edu are not named for plan usage. desk learns the answer at sign-in (the plan scope is granted or not) and at the first request (`subscription_sharing_user_not_eligible`).
- **Business admins control it.** Per app: Admin Console, Tenant settings, External access, "Use ChatGPT plan" set to Allowed. Workspace-wide: Admin Console, Usage limits, ChatGPT plan, "Usage in other services" sets a sharing percentage. Members can lower their own limits but can't override the admin [S8]. Sign in with ChatGPT itself is on "for organizations that have not set an explicit identity policy" [S9].

### The terms (Sign in with ChatGPT Terms, effective November 4, 2026) [S7]

What binds desk, and how desk meets it:

| Term | desk |
|---|---|
| §1 "Use your app's own name during sign-in"; "Do not impersonate OpenAI, another application or entity, or another open-source project." | `agent_name_hint=desk`. desk never uses Codex's client id or any other app's (principle 7). |
| §1 Tokens only through OpenAI's flow; "Do not ask users for their ChatGPT passwords or session cookies." | desk never sees a password. It never reads another tool's tokens. |
| §1 "Any persistent storage of Authentication Tokens must be local and under the user's control." | `credentials.json` in `DESK_HOME`, mode 0600, on the owner's machine. |
| §3.1 No "pooling, transferring, reselling, gifting, or sharing" plan usage or tokens; no "Using one user's subscription to fulfill another user's requests." | desk has one owner. This provider must stay off for any desk hosted for other people (hosted.md). |
| §3.1 Requests must come from "the user's local runtime or a remote runtime only that user controls." | desk on the owner's laptop, or on a box the owner controls (cloud.md). |
| §3.1 "Obtain express consent before background use." "Another user's activity must not trigger requests." | The sign-in row says, before the button, that desk's own follow-ups use the plan too (open question 2). Only the owner's own chats can wake a ChatGPT chat. |
| §3.1 "Do not provide general-purpose API access for other tools or unrelated requests." | The token never reaches a command, a tool, a package's code, a peer or a page. No route proxies requests to OpenAI. |
| §3.1 "Users must be able to use their ChatGPT plan through SIWC without paying you." | desk is free. |
| §5 "Use OpenAI names, logos, and buttons only as authorized." | A text button with OpenAI's documented label, "Continue with ChatGPT" [S12]. No logo. |
| §7 OpenAI may suspend an app's access. | Each owner's desk is its own registration, so a suspension would hit one install. |

### No published rate limits

- None of the pages gives numbers. The plan's allowance applies, and SIWC grants no extra usage [S7].
- On Go, Plus and Pro, an app's weekly limit is a percentage of your overall weekly usage: a cap, not a pool of its own. An app can reach its limit while you still have usage left. Retrying or signing in again doesn't restore usage [S8].
- Eligible requests draw on the plan's included allowance, or on credits if the owner allowed that [S8]. Usage is managed at `https://chatgpt.com/settings/usage` [S2].

### OAuth [S3, S4, S5, S6]

| | Value |
|---|---|
| Issuer | `https://auth.openai.com` |
| Authorize | `https://auth.openai.com/api/accounts/authorize`, opened in the browser |
| Token | `https://auth.openai.com/api/accounts/oauth/token`, form-encoded POST |
| Revoke | `https://auth.openai.com/api/accounts/oauth/revoke` (the discovery document's `revocation_endpoint`) |
| Keys | `https://auth.openai.com/.well-known/jwks.json`; ID tokens are RS256 |
| Scopes | `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct` |
| Resource | `resource=https://api.openai.com/v1`, on authorize, code exchange and refresh |
| PKCE | `S256` only; also fresh `state` and `nonce` on every attempt |
| First sign-in | `client_id=dynamic_agent_client`, `agent_name_hint=desk`, `ext_agent_host_id` |
| Later sign-ins | the issued `client_id`, no `agent_name_hint`; optional `login_hint` (email) or `id_token_hint` |
| Redirect | an http loopback URL on `127.0.0.1`, such as `http://127.0.0.1:1455/auth/callback`. Only the port may vary; the scheme, host and path must not. Never `localhost`. The same URI in authorize and exchange. |
| Callback | `code`, `state`, and on a first sign-in the issued `client_id`; maybe `scope`; `error=access_denied` when declined. The discovery document says `iss` comes back too (`authorization_response_iss_parameter_supported: true`). |
| Access token | one hour (`expires_in: 3600`), audience `https://api.openai.com/v1` |
| Refresh token | 30 days; each refresh returns a replacement with a fresh 30 days. "Serialize refreshes for the same session." Omit `scope` on refresh. |
| Token response | `access_token`, `refresh_token`, `id_token`, `token_type`, `expires_in`, `scope`, `earliest_refresh_at` |
| ID token checks | signature against the JWKS, issuer, audience equal to the issued client id, expiry, nonce; `sub` is the account; the same `sub` on a later sign-in; granted scopes include `chatgpt.tokens.use.direct` (a valid ID token alone doesn't authorize plan usage) |
| Revocation | `token=<refresh token>`, `token_type_hint=refresh_token`, the issued `client_id`. An empty 200 is success, even for a dead token. It "does not delete the registered client." |
| Host id | `ext_agent_host_id`, required: opaque, made once per install and kept, e.g. `urn:uuid:<v4>`. "Not an authentication credential." Signing in again doesn't make a new host. |
| Keep after sign-out | "Retain its account/client mapping and this host's ID for a later sign-in." |
| Disconnection | OpenAI doesn't notify the app. The owner disconnects in ChatGPT, Settings, Security and login, Login connections. Signing out in an app doesn't disconnect it [S8]. |

### The API [S13, S14, S15]

- **The same address as an API key:** `POST https://api.openai.com/v1/responses` and `GET https://api.openai.com/v1/models`, with `Authorization: Bearer <access token>`. "Do not point it at ChatGPT's `backend-api` endpoints." No account-id header is documented, and OpenAI's own kit sends none; it clears `OpenAI-Organization` and `OpenAI-Project` [S16].
- **Required:** `store: false`, `stream: true`, and the whole history in `input`. `previous_response_id` is not allowed over HTTP.
- **System messages:** `{type: "message", role: "system"}` items "are rejected". Use `instructions` or developer messages.
- **Refused fields** (omit): `background`, `conversation`, `max_output_tokens`, `max_tool_calls`, `metadata`, `moderation`, `multi_agent`, `prompt`, `prompt_cache_retention`, `safety_identifier`, `temperature`, `top_logprobs`, `top_p`, `truncation`, `user`.
- **Tools:** "Group function/custom tools in namespaces or supply them through `additional_tools` input items." A namespace is `{type: "namespace", name, description, tools: [...]}` with at least one function or custom tool inside [S15]. A call to a namespaced tool comes back as a `function_call` item with a `namespace` field [S15]. Not supported: image generation, file search, Code Interpreter, native computer use, hosted MCP and connectors, `tool_search`, `programmatic_tool_calling`.
- **Inputs:** text, images and files where the model takes them; no audio, video or Files API.
- **Models:** `GET /v1/models` answers `{models: [...]}`, not the usual `{data: [...]}`. Keep entries with `visibility: "list"`, show `display_name`, send `slug` as `model`, keep the server's order. The examples use `gpt-6.1-sol` and `gpt-6.2-sol`.
- **Streaming:** the usual Responses events. "Treat inference as successful only after receiving `response.completed`."
- **Usage reporting:** not documented for this route. desk reads `usage` as it does for OpenAI, and estimates when none comes (stream.ts already does).

### Errors [S6]

| Code (status) | Meaning | desk |
|---|---|---|
| `subscription_sharing_usage_limit_exceeded` (429, or in `response.failed`) | The plan's limit for desk is used up | Not retried. "Your ChatGPT plan's limit for desk is used up. Manage usage: chatgpt.com/settings/usage" |
| `subscription_sharing_user_not_eligible` (403) | Not available to this user, workspace or policy: **this is an admin block or an ineligible plan** | Not retried. "ChatGPT won't let desk use this account's plan. On a Business workspace, an admin allows it under Admin Console, Tenant settings, External access." |
| `subscription_sharing_usage_unavailable`, `subscription_sharing_user_unavailable` (503) | Usage or account can't be checked now | Retried with the reply loop's backoff |
| `subscription_sharing_unsupported_capability` (400) | A field, tool or model isn't allowed; `error.param` says which | Not retried; names `error.param` |
| `subscription_sharing_route_not_supported` (403) | Wrong method or endpoint | Not retried |
| `subscription_sharing_invalid_user` (401) | The credential wasn't accepted | One refresh, one retry; then "Sign in to ChatGPT again" |
| `chatpass_v2_scope_not_authorized`, `chatpass_v2_invalid_authorization_context` (403) | The grant doesn't allow it | Not retried; "Sign in to ChatGPT again" |
| Admission 401, 403, 503 with `{"detail": "..."}` | Before the stream opens | As 401, 403 and 503 above; `detail` is shown, never matched |
| Refresh: `invalid_grant`, `invalid_refresh_token`, `token_expired`, `refresh_token_expired`, `refresh_token_invalidated`, `refresh_token_reused` | The sign-in has ended | Tokens cleared, client id and host id kept, "Sign in to ChatGPT again" |
| A sign-in without `chatgpt.tokens.use.direct` | Plan use wasn't allowed | Signed in, plan use off, no requests; the button again |

**Today's code gets one of these wrong:** `httpError` retries every 429. `subscription_sharing_usage_limit_exceeded` must not be retried: retrying doesn't restore usage [S6, S8].

## Decisions

### 1. A profile of `openai-compatible`, not a fork

ChatGPT speaks the Responses API at OpenAI's own address. What differs is small, so it is a ninth server kind, `chatgpt`, in `src/llm/openai/profiles.ts`, plus a sign-in module. The streaming, mapping, item checks and usage code are shared.

| Profile field | `chatgpt` | Every other kind |
|---|---|---|
| `address` | `https://api.openai.com/v1`, fixed | as today |
| `key` | `"signin"` (new value) | as today |
| `models` | `"chatgpt"` (new source: `{models: [...]}`) | as today |
| `systemRole` | `developer` | as today |
| `sendsStore`, `sendsInclude` | `true`, `true` | as today |
| `toolNamespace` (new) | `"desk"` | `null` |
| `sendsMaxOutput` (new) | `false` | `true` |

- **One ChatGPT endpoint per desk,** with id `chatgpt`. `endpointSchema` refuses a `chatgpt` endpoint whose id isn't `chatgpt` or whose address isn't exactly `https://api.openai.com/v1`. So a hand edit or a restored settings version can't send the token anywhere else.
- **Models:** `list.ts` reads `{models: [...]}`, keeps `visibility: "list"` in the server's order, and names each by `display_name`. Context, effort levels and images come from OpenAI's table (`openAiModelInfo`) by slug. A slug the table doesn't know is "Not yet known to desk", as on OpenAI.
- **Effort:** top-level `reasoning: {effort}` only. `takesEffortMessages` already answers false for any kind but `openai`, so no `configuration_update` goes out until the real test shows the route takes one.
- **No price.** `priceOf` already knows only `anthropic` and `openai` kinds, so a ChatGPT chat shows tokens and no dollars. The plan pays.
- **A chat is pinned at `thread.created`** to `chatgpt`, as any endpoint is (providers.md decision 3). An OpenAI-key chat can't move to it, nor it to one.

### 2. The request: one namespace, and the bytes stay stable

`toResponsesBody` gains two lines, both driven by the profile:

```ts
if (profile.toolNamespace) body.tools = [{ type: "namespace", name: profile.toolNamespace, description: "desk's tools", tools: functionTools }];
if (profile.sendsMaxOutput && model.maxOutput !== undefined) body.max_output_tokens = ...;
```

- **Deterministic:** the namespace's name and description are constants, and the tools inside keep the order desk gives them. A chat's tools are pinned at `thread.created`, so every request in a chat sends the same `tools`.
- **The prefix holds.** The namespace changes `tools`, not `input`. Replies are stored exactly as returned, `namespace` field included, and go back unchanged, so request N's input stays a prefix of N+1's. The prefix test runs the builder's sequences through the `chatgpt` profile too.
- **Calls still name the tool.** A namespaced call is `{type: "function_call", namespace: "desk", name: "read_file", ...}`. `content.ts` reads `name`, so the tool runner needs no change. The real test confirms the name comes back bare.
- **`function_call_output` carries no namespace** at first. If the real test finds the route wants one, it is copied from the call it answers, which is stored, so the bytes stay deterministic.
- **Other profiles' bytes don't change.** Their `toolNamespace` is `null` and `sendsMaxOutput` is `true`. The recorded OpenAI and Ollama bodies in `test/llm/openai/request.test.ts` stay byte-equal. Anthropic's path isn't touched, and `test/llm/request-bytes.test.ts` passes unchanged.
- **Nothing else is sent:** no `max_output_tokens`, `previous_response_id`, `metadata`, `user`, `safety_identifier`, `temperature` or `truncation`.

### 3. The sign-in lives in its own module

New folder `src/llm/chatgpt/`:
- `oauth.ts`: the discovery document, the authorize URL, the code exchange, refresh and revoke. Pure apart from an injected `fetch`. Every request uses `redirect: "error"` and a 15-second timeout.
- `id-token.ts`: checks an RS256 ID token against OpenAI's JWKS with `crypto.subtle`. No new dependency (OpenAI's kit uses `jose`; desk doesn't need it).
- `session.ts`: the saved sign-in, the access token on demand, refresh, sign-out and status.

**The discovery document** is read at each sign-in. Its `issuer` must be `https://auth.openai.com`, and every endpoint in it must have that origin, as OpenAI's own kit checks [S16].

### 4. How the browser comes back to desk

**The redirect URI is desk's own port:** `http://127.0.0.1:<desk's port>/auth/callback`.
- It is a loopback `127.0.0.1` URL, as required. The port may differ between sign-ins, so the dev desk and an installed desk each work.
- It works wherever desk's page works. The guard already insists the browser reach desk at `127.0.0.1:<port>`, so a tunnel (`desk remote`, `ssh -L`) forwards that same port, and the callback rides it.
- A separate one-shot listener on a random port, as OpenAI's kit and Codex use, was rejected. It would not cross a tunnel, and it would be a second socket outside the guard.

**Starting.** Settings' button sends `POST /api/chatgpt/signin {}`, which passes the full guard (Host, Origin, JSON, session). desk makes a pending sign-in, kept in memory only:

`{state, verifier, nonce, redirectUri, clientId, sessionHash, startedAt}`

- `state`, the PKCE verifier and the nonce are 32 random bytes each. `sessionHash` is the starting session's, from `guard.sessionOf(req)`.
- One pending sign-in at a time. A new start replaces the old one, whose state stops working.
- It lasts 10 minutes. A restart, the starting session ending (`guard.onSessionsEnded`, sign-out or "everywhere") or Sign out voids it.
- The answer is `{url}`: the authorize URL. The page goes there in the same tab (`location.assign`), so no pop-up blocker is involved. The URL holds the state and the PKCE challenge, never the verifier.

**Coming back.** OpenAI redirects the tab to `GET /auth/callback?code=...&state=...`. This is a cross-site, top-level navigation:
- It carries no `X-Desk-Session` header. Only desk's page sends that.
- It carries no session cookie. The cookie is `SameSite=Strict`, and a navigation that began on auth.openai.com is cross-site.
- It carries no `Origin`, because it is a GET.

So the callback can't pass `guard.check`. It is handled like `/setup`: its handler calls `guard.checkSignedOut`, then proves itself with the pending sign-in's secret. In order:

1. **The guard's signed-out check:** Host must be exactly `127.0.0.1:<port>` (421 otherwise, so `localhost` and rebound names fail). A GET needs no Origin.
2. **The state, before anything else:** exactly one `state`, compared in constant time with the pending sign-in's. No pending sign-in, or no match, gets 400 "desk isn't waiting for this sign-in", and nothing is used up. So a web page that makes the browser load this URL can make desk do nothing.
3. **Still live:** under 10 minutes old, and the starting session still exists (`guard.hasSession(sessionHash)`).
4. **Used up:** the pending sign-in is dropped here, so a replayed URL fails at step 2.
5. **`iss`,** if present, must equal the issuer (RFC 9207).
6. **`error`** (such as `access_denied`) records "You didn't allow desk" and stops. No code is exchanged.
7. **One `code`, and the client id:** a first sign-in must return an issued `client_id` that isn't `dynamic_agent_client` and matches `^[A-Za-z0-9_-]{1,200}$`. A later one may leave it out but must not change it.
8. **The issued client id is saved at once,** before the exchange, so a failed exchange doesn't register desk twice [S16].
9. **The code is exchanged** with the verifier, the same redirect URI and the resource. The ID token is checked (decision 3). On a later sign-in its `sub` must match the saved one. The granted scopes are read.
10. **The tokens are saved** and the outcome is recorded for Settings.

Every answer is `303 See Other` to `/#settings`, with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, except the 400 and 421. The page then shows the outcome, read from `/api/status` as plain text. OpenAI's error text is never put in a URL or rendered as HTML.

**Why this keeps the guard as strong as it is:**
- **It can't make a desk session.** It never calls `redeem` or `newWindowSession`, and sets no cookie.
- **It does nothing without a secret only the owner's session got.** The state goes only to the page that asked for it, through a guarded route, and works once, within 10 minutes, while that session lives.
- **A stolen code is useless.** PKCE binds it to a verifier that never leaves desk's memory. A planted callback (login CSRF) needs the state, and its code fails the exchange without desk's verifier.
- **Its worst case is that the owner's own ChatGPT sign-in completes.** No model or tool output is involved.

**It is still a guard-rail change.** CLAUDE.md names exactly which routes skip the session: `/setup` and the three sign-in routes. `/auth/callback` would be a fourth. That changes invariant 6's list and signin.md's "Every request except the sign-in ones needs a session". So SWD waits for the owner's signed approval.

**No peer check.** `/setup` runs one because its code is a standing key to a desk session. The callback's effect needs desk's own PKCE verifier, so another local user who learned the URL still gets nothing. The peer check would also need `serve.ts` to hand `checkPeer` to the credentials routes: a second guard-rail edit for no gain. The owner may ask for it (open question 1).

**If the owner says no:** the "paste the address" fallback changes no guard rail. desk registers the same redirect URI but serves nothing there, so the browser shows "can't connect" at `127.0.0.1:<port>/auth/callback?...`. The owner copies that address into a field in Settings, which posts it through the full guard. It works, but it's clumsy, and only the owner's call can pick it.

### 5. Tokens are stored like keys, kept apart from keys

`credentials.json` gains one entry, written through the same read-change-write that keeps every other entry (OD), with no `await` between the read and the write:

```json
"chatgpt": {
  "issuer": "https://auth.openai.com",
  "hostId": "urn:uuid:...",
  "clientId": "oaiapp_...",
  "account": { "sub": "...", "email": "..." },
  "tokens": { "access": "...", "refresh": "...", "id": "...", "expiresAt": "...", "scopes": ["..."] }
}
```

- **The same file rules as keys:** mode 0600, written to a temp file and renamed, never versioned, inside `DESK_HOME`, which commands and the file tools can't read.
- **Never under `keys[address]`.** ChatGPT and the OpenAI API share `https://api.openai.com/v1`. `keyFor` must never return the ChatGPT token, and the ChatGPT endpoint must never get an API key or `OPENAI_API_KEY`. The provider asks one function, `credentialFor(endpoint)`: the session's access token for kind `chatgpt`, `keyFor(baseUrl)` for every other kind.
- **`hostId`** is made once (`urn:uuid:` and a v4 UUID) and kept through sign-out, as OpenAI asks. The dev desk and an installed desk have different `DESK_HOME`s, so each is its own host and its own registration.
- **Never sent to the page, a log, doctor's output, an event or a prompt.** `/api/status` gains `chatgpt: {signedIn, email, planUse, error}`, and the endpoint's status says `hasKey` and `keySource: "signin"`. Error texts are scrubbed of the access, refresh and ID tokens before they are shown or stored (`scrubKey`, once per token). The token endpoint's error bodies are read for their `error` code only.
- **Sign out** revokes the refresh token, then clears `tokens` and keeps `hostId`, `clientId` and `account`. The next sign-in reuses the client id, with the email as `login_hint`. If revocation isn't confirmed (one retry on a 5xx or a network error), the tokens are cleared anyway and Settings says: "Signed out here, but ChatGPT didn't confirm it. Disconnect desk in ChatGPT, Settings, Security and login."
- **Removing the endpoint** keeps the sign-in, as Remove keeps a key (providers.md). Sign out first to delete it.

### 6. Refresh, before expiry and one at a time

- **A timer** refreshes 5 minutes before `expiresAt`, and not before `earliest_refresh_at` when the token response gives one. It runs only while desk runs.
- **On demand:** a request that finds the token expired, or within a minute of it, waits for one refresh. That costs the same however long the chat is, so invariant 5 holds.
- **One at a time:** every refresh goes through one promise in `session.ts`. A second caller waits for the first.
- **The rotated refresh token is saved before the new access token is used.** If desk crashes in between, the next start has the new refresh token.
- **A 401 on a request** (`subscription_sharing_invalid_user` or an admission 401) triggers one refresh and one retry of the same request. The reply hasn't started streaming at a 401, so nothing is shown twice.
- **A terminal refresh error** (decision table above) clears the tokens and keeps the rest. Chats on ChatGPT say "Sign in to ChatGPT again in Settings, Model providers." A network error or a 5xx keeps the tokens and tries again later, as OpenAI asks [S6].
- **Only the running desk refreshes.** `desk doctor` and the real-model test are other processes. A second refresher would spend the refresh token and sign desk out (`refresh_token_reused`). So doctor never refreshes, and the real test refuses to run while that desk is running.

### 7. What the chat shows

- **The model picker** groups ChatGPT's models under "ChatGPT", with the line "Using ChatGPT plan" under the group name. That is OpenAI's label for the plan indicator [S12], and the only indicator.
- **The plan's limit:** the reply fails, unretried, with "Your ChatGPT plan's limit for desk is used up. Manage usage: chatgpt.com/settings/usage". desk doesn't guess when it resets [S6].
- **Not eligible or blocked by an admin:** the reply fails, unretried, with the words in the error table.
- **Signed out or ended:** "Sign in to ChatGPT again in Settings, Model providers." The chat stays readable and searchable, as any chat whose provider isn't working.
- **The guard rails are the same** as for every provider (providers.md decision 11): asks, rules, YOLO and its risk check, checkpoints, the sandbox. The YOLO token cap counts ChatGPT's tokens like any other.

### 8. Settings: one row, minimal

The owner's standing preference is minimal and clean. ChatGPT is one choice in Add ("ChatGPT"). It has no address field and no key field. Its row:

**Signed out**
> **ChatGPT** · Uses your ChatGPT plan instead of a key. Every reply in a ChatGPT chat uses it, including the steps desk takes on its own.
> [ Continue with ChatGPT ]  [ Remove ]

**Signed in**
> **ChatGPT** · t@example.com · Using ChatGPT plan · 6 models
> Manage usage ↗  [ Sign out ]  [ Remove ]

**A problem** puts one line of plain text in place of the middle line (for example "You didn't allow desk." or "ChatGPT didn't allow plan use for desk.") and shows the button again.

- **"Manage usage"** opens `https://chatgpt.com/settings/usage` in a new tab (`rel="noopener noreferrer"`).
- **The first time** sign-in works, one line shows under the row until dismissed: "Chats on ChatGPT use your ChatGPT plan, not an API key. [Got it]". OpenAI asks for a one-time welcome [S12]. It is remembered in the page's storage.
- **No Check button and no address:** the model count shows that it works, and the address is fixed.
- **No logo:** text only, in desk's own style.

### 9. doctor

One line, from `credentials.json` and the endpoint list, with no refresh (decision 6):
- `ok   ChatGPT: signed in, plan use allowed, token renews in 42 min`
- `warn ChatGPT: signed in, but plan use wasn't allowed. Continue with ChatGPT again in Settings.`
- `warn ChatGPT: the sign-in has ended. Sign in again in Settings.`
- `ok   ChatGPT: not set up`

When the access token is still valid, doctor also lists models with it (`GET /v1/models`, 3 s), as it checks other endpoints. When it has expired, doctor says "desk renews it when it runs" and makes no request. No token, email or client id is printed.

### 10. Testing without a real account

**A fake OAuth server and a fake Responses server, under `test/llm/chatgpt/`:**
- `fake-oauth.ts` serves the discovery document, a JWKS holding a key pair made at start-up, an authorize page (Allow, Deny, "Allow without plan use"), the token endpoint (codes, PKCE checked, refresh with rotation, `refresh_token_reused` on a second use) and revoke. It signs ID tokens with its key. It logs each request's parameters, never a token's value.
- The Responses side extends OC's `test/llm/openai/fake-server.ts`: it answers `/v1/models` with `{models: [...]}` and replays recorded streams, including the error codes above. It logs each request's `tools` shape, whether `max_output_tokens` or a `system` item came, and which fake token was sent.
- **Unit tests reach both through the injected `fetch`,** so the code under test keeps OpenAI's real URLs. They never open a socket to OpenAI.

**For golden paths in a real browser,** the dev desk takes `DESK_CHATGPT_FAKE=http://127.0.0.1:<port>`:
- It is honoured only with `DESK_DEV=1` (`bun run dev`), and read in `connection.ts` from the environment it's given, not in `config.ts`.
- It points the issuer and the API base at the fake.
- A saved sign-in records its `issuer`, and one made under another issuer counts as signed out. So a real token never goes to the fake, and a fake one never goes to OpenAI.
- While it is on, the ChatGPT row shows "Test server", and doctor says so.

**The opt-in real test,** `test/llm/chatgpt-real.test.ts`, which the owner runs:
- It runs only with `DESK_REAL_CHATGPT_TEST=1` and `DESK_REAL_CHATGPT_HOME` set to a `DESK_HOME` where the owner has signed in, and only while that desk is stopped (it checks the port file and refuses).
- It uses `session.ts` on that home, so a refresh's rotated token is saved back.
- It checks:
  - a tool loop in one namespace on two models, with no `input_transformations`;
  - that calls come back with `namespace: "desk"` and a bare `name`, and whether `function_call_output` needs a namespace;
  - an effort change, and whether `configuration_update` and `include: ["reasoning.encrypted_content"]` are accepted;
  - that `usage` is reported;
  - one refresh;
  - that sign-out revokes, after which a refresh is refused.

## Golden paths (G364 to G373)

G313 to G319 are reserved by providers.md's update, and pool.md and browser.md use G320 to G363. Run each on a fresh `DESK_HOME`, with `DESK_NO_OPEN=1`, on a port other than 4141. G364 to G372 use the fakes (`bun test/llm/chatgpt/fake-oauth.ts`, then `bun run dev` with `DESK_CHATGPT_FAKE`). G373 needs the owner's real account.

| Id | Flow | Steps | Expected |
|---|---|---|---|
| G364 | Sign in | Settings, Model providers, Add, ChatGPT. Continue with ChatGPT. On the fake's page, Allow. | The tab comes back to Settings, and the row says "Signed in", the email, "Using ChatGPT plan" and the model count, with the one-time line. `credentials.json` is mode 0600 and holds the `chatgpt` entry beside any keys. No token is in any response, page or console line (DevTools: `/api/status`, `/api/settings`, `/api/models`), in `/api/log` or in doctor's output. The fake's log shows `client_id=dynamic_agent_client`, `agent_name_hint=desk`, an `ext_agent_host_id`, `code_challenge_method=S256` and a redirect URI of `http://127.0.0.1:<port>/auth/callback`. |
| G365 | Declined, or no plan use | Continue with ChatGPT, then Deny. Again, with "Allow without plan use". | "You didn't allow desk." Then "ChatGPT didn't allow plan use for desk." with the button again, no ChatGPT models in the pickers, and no request to `/v1/responses` in the fake's log. |
| G366 | The callback can't be forged | With no sign-in pending, open `/auth/callback?code=x&state=y`. Start one, then open the callback with a wrong state, then let the real one finish and open its address again. Start another, sign that browser out from a second browser (Settings, Sessions), then Allow. Open `http://localhost:<port>/auth/callback?...`. | 400 "desk isn't waiting for this sign-in" each time, with nothing changed. The real one still finishes after the wrong one. The replay gets 400. The signed-out browser's sign-in doesn't finish. `localhost` gets 421. The fake's log shows no code exchange for any of them. |
| G367 | A chat with tools | A new thread on a ChatGPT model, in Ask mode: "List the files here and read the README." Approve each ask. Restart desk and send "Summarize it in one line." | Works as G301. The fake's log shows `tools` as one namespace, `desk`, no `max_output_tokens`, no `system` item, `store: false`, and the calls sent back with `namespace: "desk"`. Each request's `input` starts with the previous one's. |
| G368 | Refresh | Set the fake's access tokens to 60 s. Chat, wait 3 minutes, chat again. Restart desk and chat. Then make the fake refuse the refresh token. | Each chat works. The fake's log shows a refresh before each expiry, each with the newest refresh token. After the refusal, the row and the chat say "Sign in to ChatGPT again", and `credentials.json` keeps `hostId` and `clientId` without `tokens`. |
| G369 | The plan's limit | Make the fake answer `subscription_sharing_usage_limit_exceeded` (429), then the same in a `response.failed` event. | The chat shows "Your ChatGPT plan's limit for desk is used up. Manage usage: chatgpt.com/settings/usage". The fake's log shows one request each time, not a retry. Claude and OpenAI chats still work. |
| G370 | Blocked by an admin | Make the fake answer `subscription_sharing_user_not_eligible` (403). Then a 503 `subscription_sharing_usage_unavailable` once, then success. | The first shows the admin words, unretried. The second retries and the reply finishes. |
| G371 | Sign out and back | Sign out. Then Continue with ChatGPT again. | The fake's log shows a revoke with the refresh token. ChatGPT chats say to sign in. Anthropic and OpenAI keys are untouched. The second sign-in sends the saved `client_id` and the email as `login_hint`, with no `agent_name_hint`, and the same `ext_agent_host_id`. |
| G372 | The token and the key stay apart | Add OpenAI with a key, set `OPENAI_API_KEY` in the shell too, and keep ChatGPT signed in. Chat in each. Then hand-edit `settings.json` to give the `chatgpt` endpoint another address. | The fake's log never shows an API key, only its own tokens. The edited file is refused as a `problem`, and the ChatGPT row says so. |
| G373 | The real thing (owner) | On the owner's real account, with no fake: G364, G367 on GPT-6.2 Sol with an effort change, a restart, then G371. Then disconnect desk in ChatGPT, Settings, Security and login, and chat again after an hour. | All as on the fake. desk shows in ChatGPT's Login connections as "desk". After the disconnect, the next refresh or request ends the sign-in with "Sign in to ChatGPT again". |

## Packages (SWA to SWG)

Each follows "Rules for every package" in `docs/spec/tonight.md`: at most 150 lines of code and 150 of tests per commit, tests offline with a fake HOME. Line counts are estimates. A commit that runs over splits.

| Key | Needs | Commits | Owns |
|---|---|---|---|
| SWA: OAuth, pure | none | 1: `oauth.ts`: constants, state, nonce and PKCE, the authorize URL (first and later sign-ins), discovery with its origin checks, code exchange, refresh, revoke, token-response checks, token scrubbing (~130). 2: `id-token.ts`, RS256 against the JWKS with `crypto.subtle`: issuer, audience, `azp`, expiry, nonce, `sub` (~80) | new `src/llm/chatgpt/{oauth,id-token}.ts`; new `test/llm/chatgpt/{oauth,id-token}.test.ts`, `test/llm/chatgpt/fake-oauth.ts` |
| SWC: the `chatgpt` profile | none (parallel with SWA) | 1: `chatgpt` kind and its fixed id and address in `endpoints.ts`; the profile's `toolNamespace` and `sendsMaxOutput`; the two lines in `request.ts`; byte-equality of the other profiles and the prefix test on `chatgpt` (~40). 2: `errors.ts` maps every code in the error table before the 429 rule (~50) | `src/llm/endpoints.ts`, `src/llm/openai/{profiles,request,errors}.ts`; `test/llm/openai/{request,errors,profiles}.test.ts` |
| SWB: the saved sign-in | SWA | 1: `session.ts`: the `chatgpt` entry with `issuer` and `hostId`, the access token on demand, one refresh at a time, rotation saved first, the timer, terminal errors, sign-out with revoke, status (~140). 2: `connection.ts`: holds the session, `credentialFor`, `status().chatgpt`, `DESK_CHATGPT_FAKE` under `DESK_DEV=1` (~50) | new `src/llm/chatgpt/session.ts`, `src/llm/connection.ts`; new `test/llm/chatgpt/session.test.ts` |
| SWE: routing and models | SWB, SWC | 1: `provider.ts` takes the credential from `credentialFor`, refreshes once on a 401 and retries; `stream.ts` awaits the credential; `list.ts` reads `{models: [...]}`; a tool loop through the real reply loop on the fake servers (~90) | `src/llm/openai/{provider,stream,list}.ts`; `test/llm/chatgpt/loop.test.ts`, `test/llm/openai/list.test.ts` |
| SWD: the routes (guard-rail review) | SWB; **the owner's signed approval** | 1: `POST /api/chatgpt/signin` and `POST /api/chatgpt/signout` (full guard), the pending sign-in, voided by `onSessionsEnded` (~80). 2: `GET /auth/callback` (signed-out check, then decision 4's order), returned by `createCredentialRoutes` with one spread line; CLAUDE.md invariant 6 and signin.md's security line name the fourth route (~100) | new `src/http/chatgpt.ts` (reviewed as a guard-rail file, as `signin.ts` and `setup.ts` are), `src/http/credentials.ts` (one line), `CLAUDE.md`, `docs/spec/signin.md`; new `test/http/chatgpt.test.ts` |
| SWF: Settings and chat (web) | SWD, SWE | 1: the ChatGPT row in `providers.tsx`, in its own component file to keep that file small: Continue with ChatGPT, signed-in line, Manage usage, Sign out, the one-time line, "Test server" (~110). 2: "Using ChatGPT plan" under the picker's group (~20) | new `src/web/packages/settings/chatgpt.tsx`, `src/web/packages/settings/providers.tsx`, `src/web/packages/pickers.tsx`, `src/web/models.ts` |
| SWG: doctor, the real test, the docs | SWE | 1: doctor's line, never refreshing (~50). 2: `chatgpt-real.test.ts` (test lines only). 3: G364 to G373 into `docs/uat/golden-path.md`; providers.md row 5 points here; `SECURITY.md` names the fourth signed-out route; then `show-docs` | `src/cli/doctor.ts`, new `test/llm/chatgpt-real.test.ts`, `docs/uat/golden-path.md`, `docs/spec/providers.md`, `SECURITY.md` |

**Order:** SWA and SWC in parallel; then SWB; then SWE and, once approved, SWD; then SWF and SWG. SWA, SWB, SWC and SWE touch no guard rail. Without SWD, ChatGPT can't be signed in from the page. So the owner's approval is the critical path to "ASAP".

**Tests (offline):**
- The authorize URL's parameters, exactly, for a first and a later sign-in. The PKCE challenge matches the verifier. The redirect URI is the same in authorize and exchange. Discovery with another issuer or a foreign endpoint origin is refused.
- ID tokens: a good one passes. A wrong audience, issuer, nonce, `azp`, algorithm or key id fails, and so do an expired one and a changed signature. A refused JWKS fetch is "try again", not "signed out".
- The session: the file is 0600 and other entries survive. Two callers make one refresh. The rotated token is on disk before the access token is used. A terminal error keeps `hostId` and `clientId`. A network error keeps the tokens. An unconfirmed revoke clears locally and says so. A sign-in under another issuer counts as signed out.
- The request: the namespace's exact bytes. No `max_output_tokens` for `chatgpt`. Other profiles' recorded bodies are byte-equal. The prefix property holds on `chatgpt`. `request-bytes.test.ts` passes untouched.
- Errors: each code gives its words and its retry. A 429 with `subscription_sharing_usage_limit_exceeded` is not retried.
- Routes: start and sign-out need a session. The callback with no pending sign-in, a wrong or repeated state, a replay, a wrong `iss`, `error=access_denied`, a missing or changed client id, an ended session, or `localhost` as Host each change nothing. No response or `/api/status` holds a token.
- Credentials: the API key never goes to the `chatgpt` endpoint and the token never to another. A 401 makes one refresh and one retry.
- End to end on the fakes: a tool loop whose stored replies equal the recorded output, `namespace` included, and whose next request sends them back unchanged.

## Needs the owner

**Guard-rail changes (signed approval):**
1. **A fourth route that skips the session check:** `GET /auth/callback`. It passes the guard's Host check, has no Origin (a GET), and proves itself with a one-time, 10-minute state tied to the starting session, backed by PKCE. It goes in invariant 6's list in CLAUDE.md, in signin.md's security line and in SECURITY.md. `guard.ts` and `serve.ts` are not edited. Without it, the fallback is "paste the address" (decision 4).
2. **`src/http/chatgpt.ts` is reviewed as a guard-rail file,** as `setup.ts` and `signin.ts` are.
3. **A new kind of credential in `credentials.json`.** Changing credentials counts as an auth change under principle 3 (providers.md, "Credentials").

**Reviewed like guard rails, but not guard-rail edits:**
- `DESK_CHATGPT_FAKE`, honoured only under `DESK_DEV=1`, with sign-ins partitioned by issuer.
- `endpoints.ts`'s fixed address for `chatgpt`.
- The one spread line in `credentials.ts`.

No guard-rail file is edited: not `guard.ts`, `serve.ts`, `link.ts`, `config.ts`, the sandbox or permissions.

## Owner's decisions (2026-12-18)

- **The callback route is approved** (guard-rail change 1): `GET /auth/callback`, as decision 4 describes. No peer check on it for now, so `serve.ts` stays unedited.
- **Background use needs a switch, off by default:** "Let ChatGPT chats run in the background" in Settings. While it is off, a ChatGPT chat runs only on the owner's own message: never on another chat's message, a resume after restart or YOLO. Each such step says why it didn't run.
- **The owner's plan is Plus.**
- Questions 4 to 7 keep the draft's answers: personal use only, the name "desk", a text-only button, one account per desk.

## Open questions for the owner

1. **Approve the callback route** (guard-rail change 1)? Or use the paste-the-address fallback? And do you want the peer check on it too, at the cost of a one-line `serve.ts` edit?
2. **Background use.** The terms ask for "express consent before background use". The draft puts it in the sign-in row's text: every reply in a ChatGPT chat uses the plan, including steps desk takes on its own (tool steps, another chat's message, resuming after a restart, YOLO). Is that enough, or do you want a switch, off by default, that stops a ChatGPT chat being woken by anything but your own message?
3. **Which plan are you on?** Plus or Pro is named everywhere. Go and Business only in the Help Center. If it's a Business workspace, does your admin need to allow desk under External access? Nothing says whether a self-registered client needs that. G373 will show.
4. **Distribution.** desk qualifies as a personal project that runs locally. If desk is ever offered to other people as a paid or hosted app, OpenAI's interest form comes first, and a desk hosted for others must keep this provider off (§3.1). Agreed?
5. **The name OpenAI shows** in Login connections is `agent_name_hint`. "desk"?
6. **Text-only "Continue with ChatGPT",** no OpenAI logo. Fine?
7. **One ChatGPT account per desk.** Personal and work accounts side by side would be `chatgpt-2`, later. Fine for now?

These the real test settles, not the owner:
- whether the path `/auth/callback` is required or only an example;
- whether calls come back with a bare `name`, and whether `function_call_output` needs `namespace`;
- whether `configuration_update`, `include` and `reasoning` are accepted;
- whether `usage` is reported.

## Risks

- **It's a preview.** The pages say "limited trial" for commercial partners [S10]. Fields, codes and limits can change. The real test is the check, and the error table falls back to the generic words for any code it doesn't know.
- **No published rate limits.** The plan's weekly cap for desk is a share of your overall usage, so long YOLO runs can hit it while ChatGPT itself still works.
- **Disconnection is silent.** OpenAI doesn't tell desk. It shows at the next refresh or request.
- **Two refreshers sign desk out.** Only the running desk refreshes. Doctor and the real test never refresh while it runs.
- **The callback rides desk's port.** If desk is stopped and another user holds that port, the code they'd receive is useless without desk's verifier. That is the same port-squatting gap as signin.md's, and no worse.
- **Tools.** The route rejects hosted tools and `tool_search`. desk sends only its own function tools, in one namespace.

## Later

- More than one ChatGPT account (`chatgpt-2`).
- Running the Codex agent itself as an agent backend (providers.md row 7), with this same sign-in passed to `codex app-server` as `ACCESS_TOKEN` [S17].
- WebSocket continuation, which the route allows only within one connection.

## Sources (OpenAI's own, all read 2026-12-18)

- [S1] Plan usage, overview: https://developers.openai.com/siwc/token-sharing-open-source
- [S2] Cookbook, "Integrating Sign in with ChatGPT in your open-source app": https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt
- [S3] Registration and sign-in: https://developers.openai.com/siwc/token-sharing-open-source/sign-in
- [S4] Token reference: https://developers.openai.com/siwc/token-sharing-open-source/token-reference
- [S5] Accounts and sessions (refresh, revocation): https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions
- [S6] Errors and recovery: https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery
- [S7] Sign in with ChatGPT Terms, effective November 4, 2026: https://openai.com/policies/sign-in-with-chatgpt-terms/
- [S8] Help Center, "Using your ChatGPT plan in other apps and sites": https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites
- [S9] Help Center, "Sign in with ChatGPT": https://help.openai.com/en/articles/20001410
- [S10] Quickstart: https://developers.openai.com/siwc/quickstart
- [S11] Request a client ID: https://developers.openai.com/siwc/request-client-id
- [S12] UI/UX guidelines: https://developers.openai.com/siwc/ui-ux-guidelines
- [S13] Models and inference: https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference
- [S14] Preview limitations: https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
- [S15] Responses API reference (namespace tools, `function_call.namespace`, `additional_tools`): https://developers.openai.com/api/reference/resources/responses/methods/create, and function calling, "Defining namespaces": https://developers.openai.com/api/docs/guides/function-calling
- [S16] OpenAI's Sign in with ChatGPT DevKit, `packages/local/src/{oauth,responses,models}.ts` (pushed 2026-10-07): https://github.com/openai/sign-in-with-chatgpt-devkit
- [S17] Codex app-server with plan usage: https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server
- Discovery document: https://auth.openai.com/.well-known/openid-configuration
- Self-hosted VMs (a `127.0.0.1` callback reaches the browser's computer, not a remote VM): https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms
