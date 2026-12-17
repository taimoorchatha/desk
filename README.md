<p align="center"><img src="assets/logo.svg" width="120" alt="desk"></p>

# desk

An AI agent workspace you own and run yourself: you talk to it in a browser, and it works in a folder on your machine through tools, every command inside an operating-system sandbox. It is early (version 0.1, in progress) and runs on macOS and Linux with Anthropic's models.

## Install

desk is one binary, installed to `~/.local/bin/desk` by `install.sh`, which checks the download against the release's checksums and never uses sudo.

**While the repository is private,** download a release with the GitHub CLI and point `install.sh` at that folder:

```sh
gh repo clone taimoorchatha/desk -- --depth 1
mkdir -p ~/desk-release/download/v0.1.0
gh release download v0.1.0 -R taimoorchatha/desk -D ~/desk-release/download/v0.1.0
DESK_DOWNLOAD_BASE="file://$HOME/desk-release" DESK_VERSION=0.1.0 sh desk/install.sh
```

The release job attests each binary, and GitHub attests builds only in public repositories, so there may be no release yet. Until there is, build the binary for your machine from a checkout (see `CONTRIBUTING.md` for `bun install`):

```sh
bun run build darwin-arm64    # or darwin-x64, linux-x64, linux-arm64
mkdir -p ~/.local/bin && cp dist/desk-0.1.0-darwin-arm64 ~/.local/bin/desk
```

**Once the repository is public:** `curl -fsSL https://raw.githubusercontent.com/taimoorchatha/desk/main/install.sh | sh`.

**On Linux,** install bubblewrap (`apt install bubblewrap`). Without a sandbox, desk refuses to run commands.

## Before the first run

- **Don't export secrets in the shell that starts desk.** A command desk runs can read the start-up environment of other programs you run (see `SECURITY.md`). Keep tokens out of your shell profile, and connect the model in the browser instead.
- **Run `git config --global safe.bareRepository explicit`.** Commands can write in the workspace, and on Linux the sandbox can't stop them making a folder look like a git repository. This setting stops planted bare repositories only: your own `git` uses one only when you name it.
- **On Linux, don't run git in a folder the model created,** or read its `.git/config` first. A command can create a new `.git` there, and git runs a planted config's `core.fsmonitor` or hooks the next time you use git in that folder.

## First run

Run `desk`. It prints a sign-in link, which works once within 10 minutes, and opens it in your browser on macOS (on Linux, open it yourself).

- **Your data** lives in `~/.desk` (set `DESK_HOME` to move it).
- **The workspace,** the folder new threads work in, is `~/desk-workspace` unless you pass `--workspace PATH`. You can name another folder for each new thread.
- **Another browser:** run `desk link` for a fresh sign-in link. A browser that isn't signed in says the same.
- **Something wrong?** `desk doctor` checks the sandbox, the model, the port, the data folder, git, ripgrep and disk space, and says how to fix each failure.
- `desk --help` lists the rest, such as `--port N`.

## Connecting a model

With no working credentials, desk opens a "Connect a model" screen:

- **Paste an Anthropic API key.** desk checks it with the API, saves it to `~/.desk/credentials.json` (readable only by you), and switches without a restart. The key never goes back to the browser, into a log or into the history.
- **Or sign in** by running `ant auth login` in a terminal, then click "Check again".
- **Or try the fake model,** whose replies are canned. A banner says so.

desk looks for credentials in this order: `ANTHROPIC_API_KEY`, then the saved key, then the `ant` profile. Claude Max, Ultra and Team plans include monthly API credits; the connect screen links to how to claim them.

## What you can do

Start a thread, talk, and watch the reply stream in. The model can read, list, search, write and edit files in the thread's workspace, and run commands there. While a reply runs you can stop it, steer it with a new message, or queue one with Alt+Enter. Cmd or Ctrl-click a thread to open it beside the current one, and drag tabs to split panes. Everything you and the model do is kept in an append-only history in `~/.desk/desk.db`.

## How desk keeps you safe

- **Every command runs in an OS sandbox** (Seatbelt on macOS, bubblewrap on Linux). It can write only to the workspace and its own temp folder. It can't read your home folder, apart from toolchain folders such as `~/.cargo` and `~/.npm`, and it can never read desk's own data.
- **No network unless you allow it.** A command that asks for the network waits for your permission. Your own rules go in `~/.desk/permissions.json`. On macOS it never reaches your own machine (localhost and local sockets stay closed). On Linux, a command with the network on can reach services on 127.0.0.1, and some local sockets stay reachable either way (see `SECURITY.md`).
- **Some files are never written:** on macOS, `.env` files and git's control files anywhere in a workspace. On Linux, only the `.env` files at the top of the workspace and the git control files already in the workspace's top-level `.git` when a command starts. On both, when desk runs from its source, the code that enforces these rules.
- **Before a step changes files, desk takes a checkpoint** of the workspace in `~/.desk-checkpoints`, so the files can be rewound.
- **The browser side is locked down.** desk listens only on 127.0.0.1, a one-time link signs a browser in, and every request that reads or changes anything is checked for the right host, origin and session. Model and tool output is shown as text, never as HTML.

`SECURITY.md` lists what the sandbox still allows.

### YOLO mode

A chat can be put in **YOLO** with the Permissions picker beside the model and effort pickers. desk then stops asking before work inside that chat's folder, so a long task runs while you're away. Only you can turn it on, from the page; no tool, command, message from another chat or file the model reads can. New chats always start by asking as usual.

- **What stays true.** Commands still run in the sandbox, your deny rules still refuse, and network stays off unless you pick **YOLO + network**. These still ask: moving the chat to another folder, messaging a chat in another folder you haven't paired, and work another chat asked for. If desk can't snapshot the folder before a step, that step asks too. YOLO only allows the six workspace tools (read, list, search, write, edit and run). Every other tool is answered as in a normal chat: one desk's rules don't list, such as a tool a package adds, still asks, and messaging a chat in this folder doesn't ask. YOLO isn't offered, and a chat in it is paused, when desk runs without the sandbox, and not in desk's own source while `bun run dev` restarts on edits unless you turn on `inDevCheckout`, which turns the badge red.
- **The risk check.** Before a command runs under YOLO, desk reads it for what rewind can't undo and asks if it finds one: wide deletes, `git clean -x`, git history, git-ignored files, pipes into a shell, built-up command names, and (under YOLO + network) pushes, deploys, uploads and new packages. It is a speed bump, not a boundary: `npm test`, a script the model wrote a step ago or `python -c` can do anything inside the folder and the check can't see it. The sandbox is the boundary.
- **It ends.** At a spending cap (2.0M counted tokens a session), below 2 GB of free disk, when the chat moves folders, or 10 minutes after you close the chat, unless you pin it. The pane shows a badge with the spend and an Off button, amber for YOLO and red for YOLO + network, and the chat's timeline says when and why it ended and lists the files that changed.
- **What rewind can't undo.** It undoes file changes step by step, and "Rewind files to before YOLO" goes back to the start of the session. It doesn't restore git-ignored files, or `node_modules`, `dist`, `build` and `.venv` folders even when git tracks them (deleting those doesn't ask either), the folder's own `.git` (commits, branches, stashes), nested git repositories, anything outside the folder, or anything sent over the network.
- **What YOLO + network can send.** Anything a command can read, not only the folder: `.env` files in it, once you let this folder's be read (on Linux, also any below its top level), toolchain folders that may hold tokens (such as `~/.cargo`), and drives outside your home. Any chat that writes into the folder can try to steer the one with network. Pushes, deploys and installs can't be rewound.
- **What runs after YOLO.** Files the model edited can run outside the sandbox later, when you or your tools run them: git hooks (`.husky/*`, `lefthook.yml`), `package.json` scripts and lockfiles, `Makefile`, `*.sh`, CI workflows (with the repository's secrets after a push), `.vscode/tasks.json` and `.envrc`. When YOLO ends, desk lists the changed files with these first, marked "runs code". The list comes from checkpoints, so it leaves out git-ignored files and `node_modules`, `dist`, `build` and `.venv`: a `.vscode` folder, `.envrc` or hook your project ignores won't be listed, so look there yourself before running the project's tools. Read the listed ones before you commit, push or run the project's own tools. If the folder syncs (iCloud Drive, Dropbox and the like), whatever is written there leaves your machine, network or not.
- **Your switches** are the `yolo` section of `~/.desk/permissions.json`: `available`, `network`, `capTokens`, `offAfterClosedMinutes`, `minFreeGB`, `riskCheck`, `inDevCheckout` and `alwaysAsk` (rows that keep asking under YOLO, such as `git push*`). Turning the risk check off shows "no risk check" on every YOLO badge. Settings → Guard rails lists these switches and edits all but `alwaysAsk`, keeping each earlier file as a version.

## What isn't done yet

- **The browser can't yet answer a permission question,** rewind files or redact a message. The server already does all three; the buttons come next. Until then a command that asks for the network waits until you press Stop, unless a rule in `permissions.json` allows it.
- **The Linux sandbox is unverified:** no CI job runs its tests yet.
- **macOS binaries are unsigned.** A download through `install.sh` isn't quarantined, so Gatekeeper doesn't block it; a binary downloaded with a browser is.
- **Sign-ins never expire,** and there's no sign-out yet.
- **No model or effort picker yet:** new threads use Claude Opus 5.5 at medium effort.

## Licence and problems

Licensed under Apache-2.0. Copyright 2026 Taimoor Chatha; see `NOTICE`. The binaries embed the Bun runtime; see `THIRD_PARTY_NOTICES`.

Report bugs as GitHub issues. Report security problems privately, as `SECURITY.md` describes. To contribute, read `CONTRIBUTING.md`.
