<p align="center"><img src="assets/logo.svg" width="120" alt="desk"></p>

# desk

An AI agent workspace you own and run yourself: you talk to it in a browser, and it works in a folder on your machine through tools, every command inside an operating-system sandbox. It is early (version 0.1) and runs on macOS and Linux, with Anthropic's models, OpenAI or a ChatGPT plan, OpenRouter, or open models running on your own machine.

## Install

desk is one binary, installed to `~/.local/bin/desk` by `install.sh`, which checks the download against the release's checksums and never uses sudo. It then starts desk as your login service, so desk is running whenever you are signed in to the computer, and opens a browser tab that is already signed in (on Linux it prints the link instead, and starts no service until you have run `sudo loginctl enable-linger $USER`; see "On Linux" below). Pass `--no-service` to install the binary only; then run `desk` yourself.

**While the repository is private,** download a release with the GitHub CLI and point `install.sh` at that folder:

```sh
gh repo clone taimoorchatha/desk -- --depth 1
mkdir -p ~/desk-release/download/v0.1.0
gh release download v0.1.0 -R taimoorchatha/desk -D ~/desk-release/download/v0.1.0
DESK_DOWNLOAD_BASE="file://$HOME/desk-release" DESK_VERSION=0.1.0 sh desk/install.sh
```

The release job attests each binary, and GitHub attests builds only in public repositories, so there may be no release yet. Until there is, build the binary for your machine from a checkout (see `CONTRIBUTING.md` for `bun install`), and install it by hand:

```sh
bun run build darwin-arm64    # or darwin-x64, linux-x64, linux-arm64
mkdir -p ~/.local/bin && cp dist/desk-0.1.0-darwin-arm64 ~/.local/bin/desk
desk service install          # optional: run desk as your login service (on Linux, after enable-linger)
```

**Once the repository is public:** `curl -fsSL https://raw.githubusercontent.com/taimoorchatha/desk/main/install.sh | sh`.

**On Linux,** install bubblewrap (`apt install bubblewrap`). Without a sandbox, desk refuses to run commands. To get the sign-in window (see "Signing in"), also install `zenity` or `kdialog`. On Linux, `desk service install` (and so `install.sh`) sets up no service until you run `sudo loginctl enable-linger $USER` once. It says so, and `install.sh` then leaves desk installed but not running: run that line, then run `install.sh` again.

**Upgrading:** run `desk update` (see "Updating" below), or run `install.sh` again. If the service is already installed, `install.sh` keeps the port and folder you gave it and says that it runs the old version until it restarts; run `desk service install` again, with the same `--port` and `--workspace`, to restart it.

**Uninstalling:** `desk uninstall` stops the service and removes the binary, with the `desk.previous` that `desk update` keeps beside it, and keeps your data in `~/.desk`. `desk uninstall --data` also deletes the data folder, after you type `delete`. Rewind's snapshots in `~/.desk-checkpoints` stay either way, because every desk on the account shares them.

## Updating

- **`desk update`** installs the newest release in place of the binary you run. It downloads this computer's build, refuses it unless its hash matches the release's `SHASUMS256.txt` and it starts and names that release's version, keeps the binary it replaces as `desk.previous` beside it, and restarts the login service on the same port and folder. It prints the old and new version.
- **`desk update --check`** only says whether a newer release exists. **`desk update --rollback`** puts `desk.previous` back; running it again undoes that. If the new `desk` won't start, run `~/.local/bin/desk.previous update --rollback` instead.
- **While the repository is private,** it finds and downloads the release with the GitHub CLI, signed in with `gh auth login`. Once it is public, it needs nothing.
- **From a source checkout** it changes nothing: run `git pull` there.
- **desk never updates itself.** Once a day it asks GitHub for the newest version number and shows "Update available" at the top of the page. Turn that off in Settings with "Check for updates once a day". While the repo is private that check sees no release; `desk update --check` asks through `gh`.

## Before the first run

- **Don't export secrets in the shell that starts desk.** A command desk runs can read the start-up environment of other programs you run (see `SECURITY.md`). Keep tokens out of your shell profile, and connect the model in the browser instead.
- **Run `git config --global safe.bareRepository explicit`.** Commands can write in the workspace, and on Linux the sandbox can't stop them making a folder look like a git repository. This setting stops planted bare repositories only: your own `git` uses one only when you name it.
- **On Linux, don't run git in a folder the model created,** or read its `.git/config` first. A command can create a new `.git` there, and git runs a planted config's `core.fsmonitor` or hooks the next time you use git in that folder.

## First run

After `install.sh` on macOS, desk is already running and a signed-in tab is open on it. On Linux, open the link `install.sh` printed; if it started no service, run `desk`. `desk` prints a sign-in link, which works once within 10 minutes, and opens it in your browser on macOS (on Linux, open it yourself).

- **Your data** lives in `~/.desk` (set `DESK_HOME` to move it). A service always uses `~/.desk`.
- **The workspace,** the folder new threads work in, is `~/desk-workspace` unless you pass `--workspace PATH`. You can name another folder for each new thread, and move a thread later (see "Moving a chat to another folder").
- **Back to desk later:** `desk open` opens the running desk in your browser, signed in.
- **Something wrong?** `desk doctor` checks the sandbox, the model and each provider you added, the port, the service, the data folder, the workspace, git, ripgrep, disk space and the agent browser (on Linux, the libraries it needs), and says how to fix each failure. `desk doctor --agents` also starts each agent program you turned on and times it.
- `desk --help` lists the rest, such as `--port N` (the default is 4141).

## Signing in

A browser that isn't signed in shows a **Sign in to desk** button. Press it and desk opens a small window on the computer it runs on, titled "desk (port 4141)", that names the program that asked. Type the four letters the page shows into the window and press Sign in. The window closes after two minutes, or when you press Don't sign in, and then nothing is signed in.

- **The window never asks for a password,** and never asks you to run anything. If a window asks for either, it isn't desk's: close it. It asks for the four letters shown on desk's own page at 127.0.0.1, and nothing else.
- **No window?** On a server, over SSH or on Linux without `zenity` or `kdialog`, the page says so. Run `desk link` in a terminal on that computer and open the link it prints. A link works once, within 10 minutes. `desk link --tunnel` also says how to reach a desk on another machine through ssh.
- **A sign-in lasts 30 days.** Settings → "Browsers signed in" lists each browser with Sign out, and "Sign out everywhere" ends all of them, this one included. `desk link --revoke-all` does the same from a terminal and says how many browsers it signed out. A reply a signed-out browser started keeps running; stop it from its thread.
- **From a checkout,** `bun run dev link` does what `desk link` does for the dev desk, and `bun run dev` opens one signed-in tab on macOS (on Linux it prints the link).

## Connecting a model

With no working credentials, desk opens a "Connect a model" screen:

- **Paste an Anthropic API key.** desk checks it with the API, saves it to `~/.desk/credentials.json` (readable only by you), and switches without a restart. The key never goes back to the browser, into a log or into the history.
- **Or sign in** by running `ant auth login` in a terminal, then click "Check again".
- **Or try the fake model,** whose replies are canned. A banner says so.
- **Or use another provider:** Settings → Model providers.

desk looks for Anthropic credentials in this order: `ANTHROPIC_API_KEY`, then the saved key, then the `ant` profile. Claude Max, Ultra and Team plans include monthly API credits; the connect screen links to how to claim them. Settings → Connection says which one is in use, and has **Disconnect saved key** to delete the saved one (paste it again to undo).

**Other providers.** Settings → Model providers adds OpenAI, OpenRouter, Groq, Together, any other OpenAI-compatible server, and servers on your own machine: Ollama, LM Studio, vLLM and llama.cpp. desk offers to add an Ollama or LM Studio it finds running. A key you paste is saved to `credentials.json` like the Anthropic one. A chat stays on the provider it started on; the model picker switches models within it.

**Sign in with ChatGPT.** Pick ChatGPT in Settings → Model providers, press Add, then **Continue with ChatGPT**. OpenAI's page opens and sends you back to desk. Chats on it use your ChatGPT plan, not an API key. By default a ChatGPT chat uses your plan only to answer your own messages; Settings → ChatGPT → "Let ChatGPT chats run in the background" also lets it answer another chat's message, resume after desk restarts and run YOLO's steps.

## What you can do

Start a thread, talk, and watch the reply stream in. The model can read, list, search, write and edit files in the thread's workspace, and run commands there. The Model and Effort pickers under the message box apply to that thread; type in the model picker to search every model by name or provider. While a reply runs you can stop it, steer it with a new message, or queue one with Alt+Enter. Rename or archive a thread from its menu in the sidebar, search every thread with Mod+Shift+F, and press Mod+K for every command (Mod is Cmd on a Mac and Ctrl elsewhere). Everything you and the model do is kept in an append-only history in `~/.desk/desk.db`.

- **Panes and tabs.** Cmd or Ctrl-click a thread to open it beside the current one. Drag a chat from the sidebar, or a tab, to the edge of a pane to split it.
- **Instructions.** A new chat reads the `AGENTS.md` (or `CLAUDE.md`) files from the repository root down to its folder, once you have approved each file's exact text. Your own `AGENTS.md` in `~/.desk` comes first.
- **Activity** (in the Mod+K palette) shows what every chat is doing, tokens and estimated cost, and the machine's load.

### Moving a chat to another folder

A chat works in one folder, shown above it as "Folder: <name>". Press **Change** beside it, pick a recent folder or type another, and press **Move**, or type `/workspace <folder>` in the message box. The move takes effect at the chat's next step, with its history intact: the model is told, and everything it has read comes along. "Always" answers you gave in the old folder stop applying unless you tick "Keep this chat's "Always" answers". The timeline says where the chat moved from, with **Move back**.

- **You can't move while a reply runs.** Stop it first.
- **desk refuses some folders:** `/`, your home folder and desk's own data. A chat whose folder later becomes a link stops until you move it to the real folder, because a link can point anywhere.
- **The model can ask,** with its `change_workspace` tool. It shows a card that always asks, with no "Always", because a move makes the whole folder writable by commands. The model can't ask for folders where a written file would run later outside the sandbox, such as `~/.ssh`, `~/.config` or `~/Library`; only you can move a chat there, from the header.

### Branches and side questions

- **Branch a chat:** under a message of yours, **Edit in new branch** keeps everything above it and lets you rewrite it, and **Retry in new branch** answers it again. Under a reply, **Branch from here** continues from it. The original stays as it was, and a branch reads the history up to its start without copying it. If files changed after that point, you choose to keep them or to rewind them to it.
- **Move between branches:** the `‹ ›` arrows under a message that has branches, Alt+, and Alt+. for the previous and next branch, Alt+P for the parent, and Alt+B for the branch tree, where the arrow keys move, Enter opens, F2 renames and Delete archives. The `⑂` mark in the sidebar lists a chat's branches.
- **`/btw <question>`** asks on the side, in a panel beside the chat, even while a reply runs. The model sees the conversation so far, can't run tools in a side question, and nothing it says goes into the chat's history. From the panel you can copy the answer, **Continue as a branch**, **Run as a subtask**, or **Discard** it; Esc closes the panel. Two side questions can answer at once, and each takes at most three steps.
- **`/subtask <task>`** starts a branch with tools that works in the background, in the same folder. Its result goes back to the chat only when you press **Send result to main**.

### Chats under chats

A chat can have child chats, each with its own task. Start one yourself with **New chat under this one** in a chat's sidebar menu, or let the model start one with its `start_chat` tool and read the reply with `read_chat`. Children nest under their parent in the sidebar, and you can open one and talk to it.

- **A child the model starts can do no more than its parent:** the parent's tools, folder (or one inside it) and sandbox, no YOLO, and a token budget (500k by default). A folder outside the parent's always asks you first.
- **Only your own messages can start one,** never another chat's message.
- **Limits** in `permissions.json` (`limits.children`) cap how deep chats nest (3), how many one chat starts (20) and how many run at once in a family (4).
- **When a child finishes and nothing waits for it,** a small worker reads its reply and leaves a note in the parent, notifies you, or lets the parent carry on by itself (at most three times an hour, within its budget). The "⋯" in the parent's header line fixes the choice instead: "Always a note", "Always continue" or "Always notify me".

### Long chats

The meter beside the message box shows how full the chat's context window is. Near the limit (80% by default), desk compacts on its own before the next step: it asks the model for a summary of the older part and sends that instead. `/compact` does it now, `/compact 40%` condenses only the oldest 40%, and text after it is a focus (`/compact keep every file path`). A divider marks each compaction and opens to the summary, with **Undo compaction** (the chat sends its earlier history again) and **Branch from before** (a branch with the full history). The stored history itself is never changed. Turn automatic compaction off or move its threshold in the `compaction` block of `~/.desk/settings.json`.

### Connectors (MCP)

Settings → Connectors adds MCP servers, which give chats more tools, such as Notion's. A remote server signs in through its own page (**Connect**), or takes a token you paste. A local server is a program you name, and desk runs it inside the sandbox in a folder of its own, with no network unless you allow it. Every tool a connector adds asks before it runs, showing its full arguments, until you set a rule. Turn a connector off for one chat from that chat's menu.

### Importing chats

`desk import` lists the tools it can import chats from (Claude Code, Codex, Kiro CLI, pi, oh-my-pi, a ChatGPT export and desk's own `desk-import` files) and how many chats it finds. `desk import SOURCE` brings them in while desk is stopped; `--dry-run` shows what would come in. Secrets that match known patterns (API keys, tokens, private keys) are replaced before anything is written; `--flag-secrets` keeps them and lists where they are. `desk import undo BATCH` hides one import's chats again, and `desk import restore BATCH` shows them. While desk runs, Settings → Import does the same from the page: check a source, import it, cancel, and undo or restore an import. An imported chat is a record: desk never sends it to a model. The Imported row at the bottom of the chat list opens the list of records, and to carry on you continue one in a new chat that carries its text. `desk export --all` (or `--chat ID` for each chat, and `--out FILE`) writes your chats to a `desk-import` file.

### The agent's browser

A chat can drive a headless Chromium: open a page, read it, click, type, take screenshots and read the console and network. This is the agent's browser, not yours: it never sees your browser's profile, cookies or saved passwords. It is optional and off until you install it.

- **You install it, from Settings → Browser for agents.** desk never downloads Chromium on its own. The page says the download (108 to 138 MB, by platform) and the disk it takes (about 200 MB) before you press **Install**, and desk uses the file only if its SHA-256 matches the one desk pins. Chats made after the install get the browser tools; an older chat keeps the tools it started with. **Remove** is on the same page, and `desk uninstall` removes it. On Linux, `desk doctor` names any library Chromium is missing.
- **One empty browser per chat.** It starts when the chat first uses it, with no profile, and everything in it is thrown away when it closes. It closes on Stop, when the chat is archived or moved to another folder, when YOLO + network ends, after 10 idle minutes, and when desk exits. At most 3 are open at once; a fourth closes the one idle longest. A chat that has used its browser shows a **Browser** line in its header: it opens a live view with the page's address, the tabs, whether the network is on, and a **Close** button. The address is text, not a link.
- **Pages from the web need the network, and the network is off.** The first web page asks on the network card: **Allow** restarts the browser with the network on, and it keeps it until it closes; **Always allow network in this chat** turns the network on for that chat's commands and its browser; **Deny** refuses. Without the network, the browser still opens files in the chat's own folder, such as a built site.
- **Where it can go.** `file://` pages only inside the chat's folder, never a `.env` file. Never `localhost`, a private address or a link-local address, with one exception you set yourself: `"browser": {"localPorts": [5173]}` in `~/.desk/permissions.json` opens those ports (at most 10, each 1024 to 65535) so the agent can open a dev server you run in your own terminal. Settings → Guard rails counts it as a loosened guard rail.
- **Typing into credentials.** desk never lets the agent type into a password, one-time-code or card field, and the page's copy of such a field reads `(hidden by desk)`. It asks before typing into any other field that looks like a credential (API key, token, PIN, account number), once, with no "Always". Uploading a file to a page asks every time, even under YOLO, and only takes files from the chat's folder.
- **Downloads** land in the chat's temp folder and are thrown away with the browser. **`browser_save_download`** copies one into the folder, after a checkpoint, and never over a file that exists.
- **What a page says is untrusted.** Everything that comes from a page reaches the model inside a frame that says so and ends at a closing line with a fresh random marker, and a copy of the closing line in the page is removed. That is a request, not a boundary: a model can still decide to follow a page. What holds either way is the sandbox, the network switch, the credential rules and your cards.
- **Screenshots stay in the history.** A chat can take 20; each is a picture of up to 150 KB that every later request carries again, and **Redact** blanks one.
- **With the network on, a page can reach devices on your own network,** your router or a printer, as a command can. desk refuses such addresses by name, but it is desk's check, not the operating system's, and a page's worker, a redirect or a prefetch can still get a request out. On Linux it can reach services on 127.0.0.1 too. Keep the network off for pages you don't trust. `SECURITY.md` has the detail.

### The terminal pane (off by default)

Settings → Terminal turns on a terminal in a pane (``Ctrl+Shift+` `` opens one). It runs your login shell outside desk's sandbox, as you, with your files, keys and network, so you can run Claude Code or any other program there. Only your signed-in page can type in it; no tool, chat message or other chat can. While it is on, Guard rails shows it as loosened. In dev mode a chat's edit to the page's own code becomes the page on reload, so there it also needs `terminal.inDevMode`, and turning that on gives this up (`SECURITY.md`, T-1).

### Chats on an agent program (off by default)

A chat can run on Kiro, Codex or Claude Agent instead of desk's own loop. desk starts your own copy of the program (`kiro-cli`, `codex-acp` or `claude-agent-acp`) over the Agent Client Protocol, inside desk's sandbox, signed in with your own account in a terminal (`kiro-cli login`, `codex login`, or `claude` then `/login`). Turn each on in Settings → Agents, then pick it in the model picker of a new chat. The agent keeps its own tools and history, and asks through desk's cards. **Claude Agent is for personal use only:** it runs your own Claude Code on your own Claude account, for your own work. These chats have a looser sandbox than desk's own commands; `SECURITY.md` lists how.

### Packages and changing desk

Each feature desk ships is a package: Settings → "Loaded packages" lists them, and Settings → New threads turns tools and packages off for new chats. Every save in Settings keeps the earlier version to restore. When you run desk from its source (`bun run dev`), a chat working in the checkout can change desk itself: desk restarts on the edit, rewind undoes the files step by step, and git keeps the rest. The files that enforce the guard rails can't be edited this way. Self-editing for an installed desk comes in the next release.

## How desk keeps you safe

- **Every command the model runs is in an OS sandbox** (Seatbelt on macOS, bubblewrap on Linux). It can write only to the workspace and its own temp folder. It can't read your home folder, apart from toolchain folders such as `~/.cargo` and `~/.npm`, and it can never read desk's own data. Chats on an agent program get a looser policy, which `SECURITY.md` lists; the terminal pane runs your own shell outside the sandbox.
- **No network unless you allow it.** A command that asks for the network waits for your answer on a card (Allow for this command, Always allow network in this chat, or Deny). Your own rules go in `~/.desk/permissions.json`. On macOS it never reaches your own machine (localhost and local sockets stay closed). On Linux, a command with the network on can reach services on 127.0.0.1, and some local sockets stay reachable either way (see `SECURITY.md`).
- **Some files are never written:** on macOS, `.env` files and git's control files anywhere in a workspace. On Linux, only the `.env` files at the top of the workspace and the git control files already in the workspace's top-level `.git` when a command starts. On both, when desk runs from its source, the code that enforces these rules.
- **Before a step changes files, desk takes a checkpoint** of the workspace in `~/.desk-checkpoints`. **Rewind files to before this step**, under that step, shows the files it would restore and restores exactly those. **Redact**, under a command or its output, blanks a secret that leaked into the history.
- **The agent's browser has the same sandbox,** and Chromium runs inside it with no sandbox of its own, because macOS doesn't allow one inside another. It follows the chat's network switch, starts empty, and can't read your home folder, your browser's profile or desk's data. See "The agent's browser" above for what it can reach.
- **The browser side is locked down.** desk listens only on 127.0.0.1, a one-time link signs a browser in, and every request that reads or changes anything is checked for the right host, origin and session. Model and tool output is shown as text, never as HTML.

`SECURITY.md` lists what the sandbox still allows.

### Guard rails and their switches

Every guard rail ships safe, and you can loosen or tighten each one. It is your machine, so what matters is that only you can: a chat, a tool, a command, another chat's message or a file the model reads can't change a guard rail. Settings → **Guard rails** lists each one as "as shipped", "loosened", "tightened" or "fixed", says where its setting comes from and how to change it. While any is loosened, a banner on every page says "Guard rails loosened: N", with a link to the list.

- **The sandbox:** start desk with `DESK_UNSANDBOXED=1` to run commands with no sandbox (a banner says so; `desk doctor` fails). Start it without to bring the sandbox back.
- **Folders commands can read:** `DESK_READABLE` adds folders and `DESK_HIDE` hides them, separated by colons, set in the shell that starts desk. These switches and `DESK_UNSANDBOXED` are read when desk starts, and the login service starts desk with a fixed environment that copies nothing from your shell. To use them, run `desk service uninstall` and start `desk` from a shell that sets them; Settings → Guard rails shows which are in force. A way to give them to the service is not built yet.
- **Network, tools that ask, approval cards:** rules in `~/.desk/permissions.json`, a file shaped like `{"rules": [{"tool": "run_command", "match": "network", "effect": "allow"}]}`. `allow`, `ask` and `deny` are the effects; of the rules that match, the last decides, and a command is read part by part, so a deny on any part refuses it. Settings shows which rule decided.
- **`.env` files:** hidden from tools and commands everywhere (on Linux, commands can still read a `.env` below the top of a workspace and create new ones: `SECURITY.md` L-1, L-2). Settings → ".env files" lets a workspace's be read; its chats then show "reads .env".
- **Work requested by another chat:** Settings → "Work requested by another chat" chooses whether a message from a chat in the same folder borrows the receiving chat's own rules.
- **Limits:** `limits` in `permissions.json` caps messages between chats, steps in one reply, how deep branches go, how many side questions answer at once, and chats under chats (depth, count, budget, automatic continues). A misspelt key is reported, and desk's own limits stay in force.
- **The terminal:** the `terminal` section of `permissions.json` (`on`, `inDevMode`, `shell`, `maxRunning`, `scrollbackKB`), switched from Settings → Terminal. Off as shipped.
- **The agent browser's local ports:** `browser.localPorts` in `permissions.json` lets the agent's browser reach up to 10 ports on this machine, such as your dev server's, never desk's own.
- **Connectors:** `connectors.<id>` in `permissions.json` gives one connector's local server the network (`network`) or more folders to read (`readable`), or lets a remote one reach this machine and private networks (`localAddress`). Each connector you loosen shows as its own loosened row, naming each switch that is on.
- **Tools and packages:** Settings → Tools or Turn packages off, or `disabledTools` and `disabledPackages` in `~/.desk/settings.json`, turn them off for new threads.
- **YOLO:** see the next section. Its switches are the `yolo` part of `permissions.json`, and Settings → Guard rails edits them.

desk keeps each earlier `permissions.json` as a version (the last 50), and Settings → Guard rails → "Earlier versions of permissions.json" restores one after asking. A `permissions.json` desk can't read stops every tool call, rather than dropping a deny. Some guard rails have no switch in v0.1, and Settings says why: who counts as you (the guard on every request), protected files, folders a chat can't work in, typing into credential fields in the agent's browser, SSH host keys, security headers, linked folders, YOLO without the sandbox, and dev mode's environment.

### YOLO mode

A chat can be put in **YOLO** with the Permissions picker beside the model and effort pickers. desk then stops asking before work inside that chat's folder, so a long task runs while you're away. Only you can turn it on, from the page; no tool, command, message from another chat or file the model reads can. New chats always start by asking as usual.

- **What stays true.** Commands still run in the sandbox, your deny rules still refuse, and network stays off unless you pick **YOLO + network**. These still ask: moving the chat to another folder, messaging a chat in another folder you haven't paired, and work another chat asked for. If desk can't snapshot the folder before a step, that step asks too. YOLO only allows the six workspace tools (read, list, search, write, edit and run). Every other tool is answered as in a normal chat: one desk's rules don't list, such as a tool a package adds, still asks, and messaging a chat in this folder doesn't ask. YOLO isn't offered, and a chat in it is paused, when desk runs without the sandbox, and not in desk's own source while `bun run dev` restarts on edits unless you turn on `inDevCheckout`, which turns the badge red.
- **The risk check.** Before a command runs under YOLO, desk reads it for what rewind can't undo and asks if it finds one: wide deletes, `git clean -x`, git history, changes to files checkpoints don't keep (nested repos, `.git`, `.env` files, folders like `node_modules` or `build`), pipes into a shell, built-up command names, and (under YOLO + network) pushes, deploys, uploads and new packages. It is a speed bump, not a boundary: `npm test`, a script the model wrote a step ago or `python -c` can do anything inside the folder and the check can't see it. The sandbox is the boundary.
- **It ends.** At a spending cap (2.0M counted tokens a session), below 2 GB of free disk, when the chat moves folders, or 10 minutes after you close the chat, unless you pin it. The pane shows a badge with the spend and an Off button, amber for YOLO and red for YOLO + network, and the chat's timeline says when and why it ended and lists the files that changed.
- **What rewind can't undo.** It undoes file changes step by step, and "Rewind files to before YOLO" goes back to the start of the session. It doesn't restore `.env` files, or `node_modules`, `dist`, `build`, `.venv` and the other folders desk skips, at any depth, even when git tracks them (under YOLO, changing or deleting them asks), the folder's own `.git` (commits, branches, stashes), nested git repositories, anything outside the folder, or anything sent over the network.
- **What YOLO + network can send.** Anything a command can read, not only the folder: `.env` files in it, once you let this folder's be read (on Linux, also any below its top level), toolchain folders that may hold tokens (such as `~/.cargo`), and drives outside your home. Any chat that writes into the folder can try to steer the one with network. Pushes, deploys and installs can't be rewound.
- **What runs after YOLO.** Files the model edited can run outside the sandbox later, when you or your tools run them: git hooks (`.husky/*`, `lefthook.yml`), `package.json` scripts and lockfiles, `Makefile`, `*.sh`, CI workflows (with the repository's secrets after a push), `.vscode/tasks.json` and `.envrc`. When YOLO ends, desk lists the changed files with these first, marked "runs code". The list comes from checkpoints, so it leaves out `.env` files and the folders desk skips (`node_modules`, `dist`, `build`, `.venv` and so on): a `.vscode` folder, `.envrc` or hook your project ignores won't be listed, so look there yourself before running the project's tools. Read the listed ones before you commit, push or run the project's own tools. If the folder syncs (iCloud Drive, Dropbox and the like), whatever is written there leaves your machine, network or not.
- **Your switches** are the `yolo` section of `~/.desk/permissions.json`: `available`, `network`, `capTokens`, `offAfterClosedMinutes`, `minFreeGB`, `riskCheck`, `inDevCheckout` and `alwaysAsk` (rows that keep asking under YOLO, each a rule object such as `{"tool": "run_command", "match": "git push*"}`). Turning the risk check off shows "no risk check" on every YOLO badge. Settings → Guard rails lists these switches and edits all but `alwaysAsk`, keeping each earlier file as a version.

## Other machines: `desk remote`

desk can run on another machine you reach over SSH, such as a Mac mini at home or a server, kept running as that machine's service. You reach it through an SSH tunnel from this computer, and sign in with a one-time link. There is no sync between machines yet: each desk keeps its own threads.

- **`desk remote add [user@]host`** sets it up, one shown step at a time (`--name NAME` names it here). Each step shows its exact command and waits for your answer: check your SSH config, check the machine's host key with you, log in, read what's there, upload this desk's binary and check its SHA-256 there, run `desk service install`, `desk doctor`, open the tunnel and open it in your browser. It never asks for a password, uses your own SSH keys and agent, and runs a root step, such as installing bubblewrap, only as a line for you to run. Settings → Machines does the same with buttons.
- **`desk remote ls`** lists your machines and whether each is up. **`desk remote open NAME`** signs this browser in to it. **`desk remote update NAME`** installs this desk's version there. **`desk remote remove NAME`** takes desk off it, step by step, keeping its data unless you say otherwise, and forgets it here.
- **The host key is checked, always.** The first time, desk shows the key's fingerprint and what your own ssh knows about the host, and you check it on the machine. A changed key stops everything until you check the new one. No switch turns the check off.
- **From the machine itself,** `desk link --tunnel` prints the ssh command and the link to open it from a laptop that doesn't run desk.

## What isn't done yet

- **Six Linux sandbox gaps are open,** because bubblewrap can't do what macOS's sandbox does: a command can read a `.env` below the top of a workspace, create a `.env`, plant git control files in a nested folder, add a `commondir` to a git folder that has none (L-5), create a guard-rail file that doesn't exist yet, such as `dist/` (L-6), and reach services on localhost when it has the network. `SECURITY.md` lists them.
- **The agent browser runs only from a source checkout for now.** The installed binary can't start its browser yet, because the build doesn't carry two files Playwright reads at run time (GR-B8 in `docs/spec/browser.md`).
- **Agent chats share the agent's own home folders** with the copy you run yourself, so a command an agent chat runs can change the sessions and sign-in your own Codex or Kiro loads later. A separate home for desk's agents is the proposed fix. `SECURITY.md` says more.
- **macOS binaries are unsigned.** A download through `install.sh` isn't quarantined, so Gatekeeper doesn't block it; a binary downloaded with a browser is.
- **No sync between machines,** so a desk on another machine has its own threads.
- **Apple Events aren't closed to the sandbox on macOS yet.** See `SECURITY.md`.

## Licence and problems

Licensed under Apache-2.0. Copyright 2026 Taimoor Chatha; see `NOTICE`. The binaries embed the Bun runtime; see `THIRD_PARTY_NOTICES`.

Report bugs as GitHub issues. Report security problems privately, as `SECURITY.md` describes. To contribute, read `CONTRIBUTING.md`.
