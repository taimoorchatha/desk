# Installing and running desk

How to install desk, keep it up to date, and sign in the first time. Back to the [README](../README.md).

## Install

desk is one binary, installed to `~/.local/bin/desk` by `install.sh`, which checks the download against the release's checksums and never uses sudo. It then starts desk as your login service, so desk is running whenever you are signed in to the computer, and opens a browser tab that is already signed in (on Linux it prints the link instead, and starts no service until you have run `sudo loginctl enable-linger $USER`; see [On Linux](#on-linux) below). Pass `--no-service` to install the binary only; then run `desk` yourself.

```sh
curl -fsSL https://raw.githubusercontent.com/taimoorchatha/desk/main/install.sh | sh
```

### With Homebrew

```sh
brew install taimoorchatha/tap/desk
desk service install          # optional: run desk as your login service
```

The formula installs the same signed release binaries, checked against their checksums. Upgrade with `brew upgrade desk`, not `desk update`, so Homebrew keeps track of the version.

## Building from source

To build from source instead, see `CONTRIBUTING.md` for `bun install`, then build the binary for your machine and install it by hand:

```sh
bun run build darwin-arm64    # or darwin-x64, linux-x64, linux-arm64
mkdir -p ~/.local/bin && cp dist/desk-0.2.0-darwin-arm64 ~/.local/bin/desk
desk service install          # optional: run desk as your login service (on Linux, after enable-linger)
```

## On Linux

Install bubblewrap (`apt install bubblewrap`). Without a sandbox, desk refuses to run commands. To get the sign-in window (see [Signing in](#signing-in)), also install `zenity` or `kdialog`. On Linux, `desk service install` (and so `install.sh`) sets up no service until you run `sudo loginctl enable-linger $USER` once. It says so, and `install.sh` then leaves desk installed but not running: run that line, then run `install.sh` again.

## Upgrading

Run `desk update` (see [Updating](#updating) below), or run `install.sh` again. If the service is already installed, `install.sh` keeps the port and folder you gave it and says that it runs the old version until it restarts; run `desk service install` again, with the same `--port`, `--workspace` and `DESK_HOME`, to restart it.

## Uninstalling

`desk uninstall` stops the service and removes the binary, with the `desk.previous` that `desk update` keeps beside it, and keeps your data in `~/.desk`. `desk uninstall --data` also deletes the data folder, after you type `delete`. Rewind's snapshots in `~/.desk-checkpoints` stay either way, because every desk on the account shares them.

## Updating

- **`desk update`** installs the newest release in place of the binary you run. It downloads this computer's build, refuses it unless its hash matches the release's `SHASUMS256.txt` and it starts and names that release's version, keeps the binary it replaces as `desk.previous` beside it, and restarts the login service on the same port and folder. It prints the old and new version.
- **`desk update --check`** only says whether a newer release exists. **`desk update --rollback`** puts `desk.previous` back; running it again undoes that. If the new `desk` won't start, run `~/.local/bin/desk.previous update --rollback` instead.
- **From a source checkout** it changes nothing: run `git pull` there.
- **desk never updates itself.** Once a day it asks GitHub for the newest version number and shows "Update available" at the top of the page. Turn that off in Settings with "Check for updates once a day".

## Before the first run

- **Don't export secrets in the shell that starts desk.** A command desk runs can read the start-up environment of other programs you run (see `SECURITY.md`). Keep tokens out of your shell profile, and connect the model in the browser instead.
- **Run `git config --global safe.bareRepository explicit`.** Commands can write in the workspace, and on Linux the sandbox can't stop them making a folder look like a git repository. This setting stops planted bare repositories only: your own `git` uses one only when you name it.
- **On Linux, don't run git in a folder the model created,** or read its `.git/config` first. A command can create a new `.git` there, and git runs a planted config's `core.fsmonitor` or hooks the next time you use git in that folder.

## First run

After `install.sh` on macOS, desk is already running and a signed-in tab is open on it. On Linux, open the link `install.sh` printed. If it started no service, do what it printed. If the service refused your data folder, pick another one with `DESK_HOME=/path/to/folder desk service install`, and don't run `desk` on that folder by hand, because a desk you start yourself doesn't check the folder. Otherwise you can run `desk`. `desk` prints a sign-in link, which works once within 10 minutes, and opens it in your browser on macOS (on Linux, open it yourself).

- **Your data** lives in `~/.desk` (set `DESK_HOME` to move it). `desk service install` runs the service on the `DESK_HOME` of the shell you run it from, or `~/.desk`, and writes that folder into the service, so two desks can share a computer: `DESK_HOME=~/desk-release desk service install --port 4242`. It refuses a folder that holds files desk didn't make (one with no desk database of desk's), or one it can't read, so it never opens another program's data; pick another folder with `DESK_HOME`. Run `desk link` and `desk open` with the same `DESK_HOME` to reach that desk.
- **The workspace,** the folder new threads work in, is `~/desk-workspace` unless you pass `--workspace PATH`. You can name another folder for each new thread, and move a thread later (see [Moving a chat to another folder](using.md#moving-a-chat-to-another-folder)).
- **Back to desk later:** `desk open` opens the running desk in your browser, signed in.
- **Something wrong?** `desk doctor` checks the sandbox, the model and each provider you added, the port, the service, the data folder, the workspace, git, ripgrep, disk space and the agent browser (on Linux, the libraries it needs), and says how to fix each failure. `desk doctor --agents` also starts each agent program you turned on and times it.
- `desk --help` lists the rest, such as `--port N` (the default is 4141).

Next: [connect a model](using.md#connecting-a-model).

## Signing in

A browser that isn't signed in shows a **Sign in to desk** button. Press it and desk opens a small window on the computer it runs on, titled "desk (port 4141)", that names the program that asked. Type the four letters the page shows into the window and press Sign in. The window closes after two minutes, or when you press Don't sign in, and then nothing is signed in.

- **The window never asks for a password,** and never asks you to run anything. If a window asks for either, it isn't desk's: close it. It asks for the four letters shown on desk's own page at 127.0.0.1, and nothing else.
- **No window?** On a server, over SSH or on Linux without `zenity` or `kdialog`, the page says so. Run `desk link` in a terminal on that computer and open the link it prints. A link works once, within 10 minutes. `desk link --tunnel` also says how to reach a desk on another machine through ssh.
- **A sign-in lasts 30 days.** Settings → "Browsers signed in" lists each browser with Sign out, and "Sign out everywhere" ends all of them, this one included. `desk link --revoke-all` does the same from a terminal and says how many browsers it signed out. A reply a signed-out browser started keeps running; stop it from its thread.
- **From a checkout,** `bun run dev link` does what `desk link` does for the dev desk, and `bun run dev` opens one signed-in tab on macOS (on Linux it prints the link).
