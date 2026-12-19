# desk's principles

These come before every spec. When a spec and a principle disagree, the principle wins and the spec gets fixed.

## The core tenet: desk has no fixed shape

desk is whatever its owner wants it to be: a chat, a coding cockpit, a task board, a research desk, or something nobody has thought of yet. What never changes is the mechanism underneath:

1. **You talk to it.**
2. **It acts through tools.**
3. **It changes itself to become what you ask for**: its config, its plugins, even its core.
4. **Every change is a version you can keep, branch from, or undo.**

Everything else is replaceable. desk ships with features, but **even the features we ship are optional**. A fresh install is one starting point, not the point.

## What follows from the tenet

### 1. A small core; everything else is a package
- **The core is the mechanism only:** the event log, the reply loop, the tool runner, the model adapters, the guard, versions and recovery. You should be able to read it in an afternoon.
- **Everything a user sees or uses is a package,** including the chat UI, the thread list, each tool, workstreams, memory and integrations. Each one can be turned off, replaced or forked without breaking the rest.
- **Built-ins use the same API as everyone else.** If a shipped feature needs a private side door, the API is wrong. Fix the API.

### 2. Extendable without forking
- **Named extension points** let a package add things without editing desk: tools, model providers, event types, triggers, prompt sections, routes, settings, and UI slots (panels, message renderers, commands, keybindings, themes).
- **Data outlives code.** Unknown event types are stored and passed on untouched, so a package can be turned off and back on without losing anything.
- **A broken package fails alone.** It's turned off and reported; desk keeps running.

### 2b. Plugging in is pluggable
The package system itself is made of packages. The core keeps only a tiny bootstrap that loads a list of packages. Everything about how packages are found, fetched, trusted and run comes from replaceable parts:
- **Sources** (where packages come from): a local folder, a git repo, npm, a registry, a link someone shared.
- **Runtimes** (how a package runs): in the page, in a sandboxed iframe, in a sandboxed subprocess, as WASM.
- **Trust policies** (who may install what, and what permission prompts look like).
- **Slot kinds** and **extension-point kinds**: new kinds of places to plug into, not just new plugins.

desk ships default implementations of each, registered through the same API as everyone else. Safe mode loads only the defaults. The parts that decide trust and isolation are guard rails (principle 3): replacing them needs your signed approval.

### 3. Modifiable by you and by desk
- **Edits go through the front door.** desk edits its config, its packages and its core through ordinary commits, tests and a version you switch to. No hidden overrides, no monkey-patching.
- **There is always a way back.** A launcher the agent can't modify keeps the last good version, a recovery page and a safe mode with every package off.
- **Guard rails are the exception.** Changes to auth, permissions, the sandbox and the launcher need your explicit, signed approval. Everything else is fair game.

### 4. Easy to improve and configure
- **Config is plain files in one place** (`~/.desk/`), readable and versioned. Code-level config (an `init` file, like Neovim's) is for when settings aren't enough.
- **Defaults work with no config at all.** Every option is something you can change, never something you must set.
- **Asking is a way to configure.** "Make the sidebar narrower" or "add a tool that checks my CI" should end in a committed change you can review and undo.

### 5. Code a human can read
- **Plain, linear code** that the owner can explain line by line.
- **Focused commits:** one change each, easy to review and undo.
- **Few dependencies.** No file over 500 lines.
- **Self-editing depends on this.** desk can only safely change what desk and its owner both understand.

### 6. Safe by structure, not by hope
- **Locked down by default.** desk binds to localhost, and every request passes the guard.
- **An OS sandbox, not a list of banned commands,** for what the agent runs.
- **Never edit what the model already saw.** History is append-only, because the model's own reasoning depends on it.
- **Guard rails are defaults, not limits.** Everything ships safe, and the owner can turn any guard rail off or loosen it: the sandbox, network, the always-ask list, risk checks, caps. It is the owner's machine and the owner's responsibility. What stays fixed is *who* can loosen them: only the owner, through the UI, a config file or a command, and always visibly (a badge or banner while it's off). A model, a peer chat, a skill or tool output can never loosen a guard rail on its own, or a prompt injection could do it for you.

### 7. Yours
- **Self-hosted, with any model provider.** Your data stays on your machines, and your rules win over desk's defaults.
- **Every way to reach a model is a package,** of one of two kinds:
  - **Model providers** implement the narrow `Llm` interface: API keys, cloud accounts (Bedrock, Vertex, Foundry), sign-in programs that allow third-party tools, and local models.
  - **Agent backends** drive another vendor's agent over ACP when that is the only sanctioned route. Kiro with your company identity works this way: desk runs your own `kiro-cli`, and your login never leaves it.
  - A company-specific route lives in its own package, never in the core, and you install it only where you need it.
- **Only routes the vendor allows.** desk never impersonates another client or lifts another tool's tokens.
- **Honest about limits.** Say what was verified and how, and what wasn't.

## How to use these

- **Before adding a feature,** ask whether it belongs in the core, because it's true for everyone forever, or in a package, because it's true for some people today. Almost everything is a package.
- **Before shipping a feature,** check that it can be turned off and that desk still works without it.
- **When a spec makes something hard to extend or replace,** fix the spec.

## Where we are against this

M1 and M2 build the core mechanism. The package system arrives in M8, so until then built-in features are wired directly. To keep the move cheap, every feature is written as if it were already a package: its own files, registration through one list (as `builtinTools` does), and no reach into other features' internals. When M8 lands, the chat UI, the thread list and every tool move behind the package API, proving that built-ins need nothing private.
