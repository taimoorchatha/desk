<p align="center"><img src="assets/logo.svg" width="120" alt="desk"></p>

# desk

desk is an AI agent workspace you own and run yourself: you talk to it in a browser, and it works in a folder on your machine through tools. Every command it runs is inside an operating-system sandbox, with no network unless you allow it, so you can run coding agents without handing them your machine.

It is early (version 0.1) and runs on macOS and Linux, with Anthropic's models, OpenAI or a ChatGPT plan, OpenRouter, or open models running on your own machine.

![A chat in desk: the model reads the code, edits a file, runs the tests in the sandbox and sums up](docs/images/demo.gif)

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/taimoorchatha/desk/main/install.sh | sh
```

This checks the download against the release's checksums, installs `~/.local/bin/desk` without sudo, starts desk as your login service and opens a signed-in tab (on Linux it prints the link). Pass `--no-service` to install the binary only.

- **With Homebrew:** `brew install taimoorchatha/tap/desk`, then `desk service install` to keep it running at login. Upgrade with `brew upgrade desk`.
- **On Linux,** install bubblewrap first (`apt install bubblewrap`); the service needs one more step. See [On Linux](guides/install.md#on-linux).
- **From source:** see [Building from source](guides/install.md#building-from-source).
- **Before the first run,** read [these three tips](guides/install.md#before-the-first-run), then [connect a model](guides/using.md#connecting-a-model).

## Features

### Chats

- **Chat in a browser tab.** Replies stream in; stop one, steer it, or queue a message for after it. ([guide](guides/using.md#what-you-can-do))
- **Works in a folder.** The model reads, lists, searches, writes and edits files, and runs commands there.
- **Model and Effort pickers** for each chat; type to search every model.
- **Rename, archive and search** every chat (Mod+Shift+F).
- **Panes and tabs.** Open chats side by side and drag to split. On a narrow screen, open chats show as one list of rows.
- **Right-click menu** on chats, messages, steps and tabs, with each item's shortcut.
- **Branches.** Edit, retry or branch from any message; the original stays as it was. ([guide](guides/using.md#branches-and-side-questions))
- **Side questions.** `/btw` asks on the side without touching the chat; `/subtask` works in the background. ([guide](guides/using.md#branches-and-side-questions))
- **Move a chat to another folder,** history intact, with `/workspace`. ([guide](guides/using.md#moving-a-chat-to-another-folder))
- **Import chats** from Claude Code, Codex, Kiro CLI, pi, oh-my-pi or a ChatGPT export, and export your own. ([guide](guides/using.md#importing-chats))
- **Light, dark or system theme.**

### Agents and models

- **Anthropic** with an API key or `ant auth login`, plus OpenAI, OpenRouter, Groq, Together and any OpenAI-compatible server. ([guide](guides/using.md#connecting-a-model))
- **Local models:** Ollama, LM Studio, vLLM and llama.cpp. ([guide](guides/using.md#other-providers))
- **Sign in with ChatGPT** to use your ChatGPT plan. ([guide](guides/using.md#sign-in-with-chatgpt))
- **Chats under chats.** You or the model start child chats with their own task; a child the model starts can never do more than its parent. ([guide](guides/using.md#chats-under-chats))
- **Chats talk to each other.** A chat can find, message and ask your other chats; a chat in another folder asks you first.
- **Connectors (MCP)** such as Notion. Each tool a connector adds asks before it runs. ([guide](guides/using.md#connectors-mcp))
- **The agent's browser,** a headless Chromium per chat, sandboxed and empty. Off until you install it. ([guide](guides/using.md#the-agents-browser))
- **Agent programs (off by default).** Run a chat on your own Kiro, Codex or Claude Agent, with a looser sandbox: its commands have the network and can write the agent's own session folders (see [SECURITY.md](SECURITY.md)). ([guide](guides/using.md#chats-on-an-agent-program-off-by-default))
- **Activity** shows what every chat is doing, tokens, estimated cost and the machine's load.

### Safety

- **OS sandbox for every command** (Seatbelt on macOS, bubblewrap on Linux). It writes only in the chat's folder and its own temp folder. ([guide](guides/safety.md#the-safety-model))
- **No network unless you allow it,** on a card: Allow, Always or Deny.
- **Checkpoints and rewind.** desk snapshots the folder before each step that changes files, so you can undo it.
- **Redact** a secret that leaked into the history.
- **Guard rails you control.** Each ships safe, only you can change one, and a banner shows while any is loosened. ([guide](guides/safety.md#guard-rails-and-their-switches))
- **YOLO mode (off by default).** A chat stops asking inside its folder, still sandboxed, capped and risk-checked. ([guide](guides/safety.md#yolo-mode))
- **Locked to your machine.** desk listens only on 127.0.0.1, and a browser signs in through a one-time link or a window on your computer. ([guide](guides/install.md#signing-in))
- **Terminal pane (off by default).** Your own shell in a pane, outside the sandbox. ([guide](guides/using.md#the-terminal-pane-off-by-default))

### Memory and context

- **Instructions.** New chats read the `AGENTS.md` or `CLAUDE.md` files you approved. ([guide](guides/using.md#what-you-can-do))
- **Memory.** Short notes that new chats start with, for every chat or one folder. A note a chat proposes asks you first, by default; Settings → Memory lists them all.
- **Long chats.** A meter shows how full the context is; desk compacts near the limit or on `/compact`, and you can undo it. ([guide](guides/using.md#long-chats))
- **Observational memory (off by default).** A small model keeps dated notes that stand in for a long chat's older messages.
- **desk explains itself.** A chat can look up how any of desk's features works.

### Running desk

- **One binary** that runs as your login service. ([guide](guides/install.md#install))
- **Updates you choose.** `desk update` checks the download and can roll back. ([guide](guides/install.md#updating))
- **`desk doctor`** checks the sandbox, model, port, service and toolchain, and says how to fix each failure. ([guide](guides/install.md#first-run))
- **Other machines.** Run desk on a box you reach over SSH and open it from here. ([guide](guides/remote.md))
- **Everything is a package.** Settings lists them and turns most of them off; every save keeps an earlier version. ([guide](guides/using.md#packages-and-changing-desk))

## Commands

| Command | What it does |
|---|---|
| `desk` | Start desk and open it in the browser (`--port N`, default 4141; `--workspace PATH`, default `~/desk-workspace`) |
| `desk open` | Open the running desk in your browser, signed in |
| `desk link` | Print a one-time link that signs a browser in (`--tunnel`: how to reach it through ssh; `--revoke-all`: sign every browser out) |
| `desk doctor` | Check that this machine can run desk, and say how to fix what can't (`--agents`, `--connectors`: also start and time each one; `--json`) |
| `desk update` | Install the newest release, keeping the old one as `desk.previous` (`--check`: only say if there is one; `--rollback`: put the old one back) |
| `desk service install` | Run desk as your login service, on `DESK_HOME` or `~/.desk` (a folder another program made is refused) |
| `desk service uninstall` | Stop the service and remove it |
| `desk service status` | Say whether the service is installed and running (`--json`) |
| `desk remote add [user@]host` | Set desk up on a machine you reach over SSH, one shown step at a time (`--name NAME`) |
| `desk remote ls` | List your other machines and whether each is up |
| `desk remote open NAME` | Sign this browser in to the desk on that machine |
| `desk remote update NAME` | Install this desk's version there |
| `desk remote remove NAME` | Take desk off that machine and forget it here |
| `desk import` | List the tools desk can import chats from |
| `desk import SOURCE [PATH]` | Import those chats while desk is stopped (`--dry-run`; `--flag-secrets`: keep secrets and list them) |
| `desk import undo BATCH` | Hide one import's chats |
| `desk import restore BATCH` | Show them again |
| `desk export` | Write chats to a `desk-import` file (`--all`, or `--chat ID`; `--memories`; `--out FILE`) |
| `desk uninstall` | Remove the service and the binary, keeping your data (`--data`: delete the data too) |
| `desk --version`, `desk --help` | Print the version, or every command and option |

### In the app

Mod is Cmd on a Mac and Ctrl elsewhere.

| Keys | What they do |
|---|---|
| Mod+K | Show every command |
| Mod+Shift+F | Search every chat |
| Mod+B | Hide or show the sidebar |
| Enter, Shift+Enter, Alt+Enter | Send (or steer a running reply), new line, queue for after the reply |
| Esc | Stop the reply |
| Mod+W or Alt+W | Close tab |
| Mod+\\ or Ctrl+\\ | Move tab to a new pane on the right |
| Ctrl+Tab or Alt+], Alt+[ | Next tab, previous tab |
| Mod+1 to 9 (or Alt, or Ctrl) | Focus pane 1 to 9 |
| Ctrl+M or Alt+M, Alt+Shift+M | Minimize pane, restore minimized panes |
| Alt+, and Alt+. | Previous and next branch |
| Alt+P, Alt+B, Alt+T, Alt+F | Parent branch, show the branch tree, jump to a branch, branch from the last message |
| Alt+/, Alt+Shift+/ | Ask on the side, ask on the side about the selection |
| Shift+F10 or the menu key | Open the right-click menu |
| Ctrl+Shift+\` | Open a terminal (when the terminal is on) |
| Mod+Escape | Leave the terminal |

Type these in the message box:

| Command | What it does |
|---|---|
| `/workspace <folder>` | Move this chat to another folder |
| `/compact [40%] [focus]` | Condense the older part of this chat into a summary |
| `/btw <question>` | Ask on the side |
| `/subtask <task>` | Work on the side, in the background |
| `/tree` | Jump to a branch |
| `/fork [message]` | Branch from the last message |

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/images/chat.png" alt="A finished reply with its steps: the file edit shows its diff, and the test run says it was sandboxed with the network off"><br><sub>A reply with its steps: the diff, and a sandboxed test run.</sub></td>
    <td width="50%"><img src="docs/images/permission.png" alt="A card asking before a command that needs the network, with Allow, Always and Deny"><br><sub>A command asks before it uses the network.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/panes.png" alt="Two chats side by side in panes, in the light theme"><br><sub>Two chats side by side, in the light theme.</sub></td>
    <td width="50%"><img src="docs/images/settings.png" alt="Settings, Guard rails: each safety setting, whether it is as shipped, and how to change it"><br><sub>Settings → Guard rails: each one, and how to change it.</sub></td>
  </tr>
</table>

The screenshots come from a demo project on desk's fake model, with scripted replies.

## Guides

- [Installing and running desk](guides/install.md): install, updating, Linux, the first run and signing in.
- [Using desk](guides/using.md): connecting a model, and each feature in detail.
- [How desk keeps you safe](guides/safety.md): the sandbox, guard rails and their switches, and YOLO mode.
- [Other machines](guides/remote.md): `desk remote`.

## What isn't done yet

- **Six Linux sandbox gaps are open,** because bubblewrap can't do all that macOS's sandbox does. See [Open gaps](guides/safety.md#open-gaps) and `SECURITY.md`.
- **The agent's browser runs only from a source checkout.** The installed binary can't start it yet ([why](guides/using.md#the-agents-browser)).
- **Self-editing runs only from a source checkout.** For an installed desk it comes in the next release.
- **Agent chats share the agent's own home folders** with the copy you run yourself, so an agent chat can change your own Codex or Kiro sessions. See [Open gaps](guides/safety.md#open-gaps).
- **No sync between machines,** so a desk on another machine has its own threads.
- **Apple Events aren't closed to the sandbox on macOS yet.** See `SECURITY.md`.

## Licence and problems

Licensed under Apache-2.0. Copyright 2026 Taimoor Chatha; see `NOTICE`. The binaries embed the Bun runtime; see `THIRD_PARTY_NOTICES`.

Report bugs as GitHub issues. Report security problems privately, as `SECURITY.md` describes. To contribute, read `CONTRIBUTING.md`.
