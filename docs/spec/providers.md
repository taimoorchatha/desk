# Providers spec: every way to reach a model

Comes after release v0.1, as its own milestone. It is based on provider research with skeptic-checked terms (2026-12-15). The principle: every route is a package, of one of two kinds, and only routes the vendor allows.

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

- **Model metadata:** `ModelInfo` gains capability flags: `efforts`, `tools`, `reasoning: "replayable" | "text-only" | "none"`, `vision` and `caching`.
- **Reasoning stays with its provider:** `msg.assistant.provider` (now in `src/types.ts`) records which provider wrote each turn, and every adapter drops reasoning blocks from other providers before sending.
- **Credentials:**
  - Stored in `~/.desk/credentials/<provider>/<account>.json`: mode 0600, written atomically, outside any versioned config.
  - Hidden from the sandbox and the file tools.
  - Never in the event log or a prompt.
  - Delegated methods store nothing.
  - Changing credentials counts as an auth change under principle 3.

## Packages, in order

| # | Package | Kind | Auth | Notes |
|---|---|---|---|---|
| 1 | `anthropic` | provider | API key; `ant auth login` profile | Exists. Moves behind the registry. |
| 2 | `bedrock` | provider | delegated: the AWS credential chain, e.g. `aws sso login` with your company's IAM Identity Center | `AnthropicBedrock` (bedrock-runtime) or `AnthropicBedrockMantle`. Messages, tools and thinking pass unchanged. No `/v1/models`, so a configured model list with a health check that doesn't depend on listing. **The cleanest route at work** if the organization enables Claude on Bedrock. |
| 3 | `kiro` | agent backend | delegated: `kiro-cli login`, choosing "Use with Your Organization" | Spawns `kiro-cli acp --agent-engine=v3 --workspace-trust=untrusted` by absolute path; needs kiro-cli 3.9.0 or later. Never reads `data.sqlite3` or any token. Maps ACP updates to `tool.started` and `tool.ended` and model text to live text. Routes `session/request_permission` through desk's approval card. **Don't treat an empty `authMethods` as "signed in"**: check `auth/status` or try `session/new` (open issue #6603). |
| 4 | `openai-compatible` | provider | API key | One adapter covers OpenAI (Responses API), OpenRouter, Ollama and LM Studio. Tool calls translate to `function_call` and `function_call_output`. Reasoning is kept as encrypted items with `store: false`. |
| 5 | `chatgpt` | provider | OAuth PKCE (Sign in with ChatGPT, preview, terms effective 2026-11-04) | Responses API. Tools must be wrapped in one namespace, and `max_tokens` is dropped. Business admins can block it. Read the preview limits before shipping. |
| 6 | `gemini` | provider | API key or Vertex ADC | `functionDeclarations`. `thoughtSignature` and thought parts are kept opaque. No Gemini CLI OAuth: its terms forbid third-party use. |
| 7 | `claude-code`, `codex` | agent backend | the user's own login inside the unmodified CLI | Personal use only. Ask Anthropic before shipping `claude-code` to others: the terms bar offering claude.ai login "unless previously approved". |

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
