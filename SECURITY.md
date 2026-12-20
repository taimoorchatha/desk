# Security

## Reporting a problem

Report a vulnerability privately through GitHub: the repository's **Security** tab, then **Report a vulnerability**. Please don't open a public issue, and please give a way to reproduce it.

## What's in scope

- **The browser guard and sign-in:** anything that lets another web page, another site or another local program read or change desk without a signed-in session, or sign a browser in without the owner's answer in desk's window or the owner's own `desk link`. That includes the sign-in window, the links and `desk link`, and a session that outlives its 30 days or its sign-out.
- **The sandbox:** a command the model runs that writes outside its workspace and temp folder, reads something hidden (your home folder, desk's data, `~/.ssh`), reaches the network while it's off, or reaches localhost or a local socket at all. Anything beyond the allowances and open Linux gaps listed below counts.
- **The file tools and permission rules:** a tool call that escapes the workspace, writes a protected file, or runs without the permission the rules require. A model that changes a rule.
- **Keys and history:** an API key reaching the browser, a log or the event history; redacted text that can still be read through desk.
- **`install.sh`:** installing anything whose checksum doesn't match.

Out of scope: the allowances and open gaps below, which are known; anything that needs your user account already; running with `DESK_UNSANDBOXED=1`; and the fake model.

## The threat model in seven lines

1. desk runs as you, on your machine, listening only on 127.0.0.1; you and your user account are trusted.
2. The model is not trusted, and neither is anything it reads, since a file or a web page can carry instructions (prompt injection).
3. So every command the model runs is confined by the operating system, and the file tools apply the same rules in process.
4. Other web pages and other local programs are not trusted, so every request that reads or changes anything must carry the right host, origin and session, and a session is two secrets (see "Signing in").
5. The history is append-only, so the model's past is never rewritten behind its back; redaction is the one, recorded, exception.
6. YOLO mode, which stops desk asking before work in a chat's folder, can be turned on only by the owner, from the page. The sandbox is still the boundary, and the risk check on commands is a speed bump: code a command runs that the check can't see, such as `npm test`, a script the model wrote or `python -c`, gets past it (a command it can't parse asks); so network is a separate, red choice, and rewind can't undo `.env` files, `node_modules`, `dist`, `build`, `.venv` and the other folders desk skips, nested repos, the folder's own `.git` or anything sent over the network.
7. Signing in is the owner's act, on the computer desk runs on: a person types a code into a window desk opens there, or runs `desk link`. A program running as another user, or one desk started itself, can't sign anything in.

## Signing in

- **The window never asks for a password, and never asks you to run anything.** The one thing it asks for is the four letters shown on desk's own page, at 127.0.0.1, in the browser you just pressed "Sign in to desk" in. It is titled "desk (port 4141)" (the port desk serves) and names the program that asked. If a window asks for a password, or to run a command or open a link, it isn't desk's: close it and tell us. A fake window can't be stopped, since a sandboxed command can show one. It gains nothing: four letters mean something only to the page that holds that request's id.
- **A session is two secrets,** and the cookie alone signs nothing in. Browsers send a cookie to every port on 127.0.0.1, so any other local server you open in the same browser receives desk's. So desk also gives the page a random token, which the page keeps in its own `localStorage` and sends as the `X-Desk-Session` header (and as the `s` parameter of the live socket's address) to desk's own address only. The guard needs both, and finds the session by the token. A copied cookie, or a page on another port, gets a 401.
- **A sign-in lasts 30 days, from the day it is made.** Settings → "Browsers signed in" signs one browser out, or all of them. `desk link --revoke-all` does the same from a terminal, and also voids any sign-in link not yet used.
- **Only the owner can sign in.** Before desk opens a window or accepts a link, it asks the operating system which program is on the other end of the connection, and refuses one run by another user. On Linux it also refuses any program desk started, and on macOS the sandbox stops a command connecting to desk at all, so a command the model runs can't sign itself in. If desk can't make that check on a machine, it says so at start-up and shows no window; `desk link` then works without the check.
- **Tries are limited:** three sign-in requests a minute and twelve an hour, counted for each asking program, and one request at a time: a second request while one waits cancels both. `desk link` is never limited.
- **desk answers only as `127.0.0.1`,** never as `localhost`, where another user's server could stand in for it.
- **The way back to desk after an OAuth sign-in.** `GET /auth/callback`, where the browser comes back after the OAuth sign-ins desk starts (ChatGPT, connectors), is the fourth route that needs no session (the owner approved it on 2026-12-18, for both). Its handler (`src/http/oauth-callback.ts`) calls `guard.checkSignedOut` for the Host check, then needs the one-time state of a pending sign-in that the owner's session started within 10 minutes and that is still live; the state works once, and PKCE binds the code to a verifier that never leaves desk. It never makes a desk session or sets a cookie.
- **The sign-in link is never in a program's arguments.** On macOS, any user can see other users' arguments with `ps`, so desk gives the link to the browser through a pipe. On Linux it prints the link and opens nothing. desk also prints the link at start-up (not when it runs as a service), and it works once, within 10 minutes, for programs run as you.

What this does not cover, stated plainly:

- **Another user squatting desk's port while desk is stopped.** That user can listen on 127.0.0.1:4141 and serve a page that looks like desk. A browser that visits it sends desk's cookie, and the page can read desk's `localStorage`, because it is the same origin. That user can then call the real desk with both once it starts, because ordinary requests don't check who is asking, only the sign-in does. Nothing in sign-in can stop a browser sending its cookie. Running desk as a service keeps the port held.
- **A program that forwards connections counts as whoever runs it.** Docker Desktop, an `ssh -L` or `-R` tunnel and VS Code's port forwarding run as you, so what they forward passes the check. Through one, a stranger can make the window appear, use up that program's tries and cancel your request. They can't finish one: that needs you to type the code into the window.
- **On Linux with X11,** any program in the desktop session can fake input in the window and read the screen. There the window means "someone in this desktop session". Wayland doesn't allow that for a native window. A sandboxed command with the network on may count as such a program, and it can type into a terminal, which is the larger problem.
- **On macOS, Apple Events aren't closed to the sandbox yet,** so a sandboxed `osascript` can send them to other apps, depending on what the app that launched desk is allowed to control. Closing them is not built.
- **Signing a browser out doesn't stop work it started.** A reply keeps running; stop it from its thread. "Everywhere" means this desk: each desk, such as the dev desk or one on another machine, keeps its own sign-ins.
- **A program that runs as you, outside the sandbox,** and a browser extension allowed to reach 127.0.0.1 can already read `~/.desk` or desk's page. No local scheme stops them. That includes desk's own code after a self-edit in a dev desk.

## What the default sandbox still allows

These are known, and each is a deliberate trade-off or an open issue.

- **Reading the system outside your home folder.** `/tmp`, `/var/tmp`, `$TMPDIR` (other chats' temp folders, other programs' files and sockets) and `/Volumes` are hidden from commands, so a command that reads them is in scope.
- **Reading other programs' command lines and start-up environment.** On macOS a command can ask the kernel for the arguments and environment any of your processes started with (`KERN_PROCARGS2`), and no sandbox rule blocks it. Issue #19 named only command lines; a later audit read desk's own start-up environment from inside the sandbox, secrets included. So any secret exported in the shell that starts desk, or any program you run, can be read. **Don't export secrets in that shell.** Connect the model in the browser, or with `ant auth login`. From a checkout, `bun run dev` keeps `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` out of desk's environment and loads `~/.env` into memory only, but passes every other variable on.
- **Toolchain folders in your home folder are readable:** `~/.bun`, `~/.cargo`, `~/.rustup`, `~/.nvm`, `~/.npm`, `~/.cache`, `~/.local/bin`, `~/.local/share/pnpm`, `~/.gitconfig`, and anything in `DESK_READABLE`. A token cached in one of these can be read.
  - **On macOS, eleven toolchain caches in `~/Library/Caches`** are readable too: `Homebrew`, `pip`, `go-build`, `pnpm`, `Yarn`, `node-gyp`, `ms-playwright`, `typescript`, `deno`, `org.swift.swiftpm`, and macOS's own `python3`'s bytecode of `/Applications` and `/Library` (`com.apple.python/Applications` and `com.apple.python/Library`), which holds Xcode's standard library. The rest of that folder is not, and a command can't list it. Bun's cache (`bun`) and the rest of `com.apple.python` hold compiled copies of source files from any folder Bun or `python3` ran, hidden ones included, with any secret written in them, so they stay unreadable. The cost: a sandboxed `bun` transpiles every large file again on each run (`bun test test/web/threads.test.tsx` took 308 ms instead of 231 ms). Browsers keep copies of the pages you visited there, and other apps keep their data there. A tool whose cache isn't on the list (Poetry, CocoaPods) can't read it until you add its folder to `DESK_READABLE`.
  - **Browsing data in `~/.cache`.** `~/.cache` is readable whole. On Linux, browsers keep their caches there (`~/.cache/mozilla`, `~/.cache/google-chrome`, `~/.cache/chromium`), so a command can read copies of pages you visited. Add those folders to `DESK_HIDE` to hide them. Browser profiles themselves (history, cookies, saved passwords) are elsewhere in home and are not readable.
- **macOS system services.** Commands can look up every system service except the clipboard.
- **Commands and file edits in the workspace run without asking.** Only the network asks first.
- **With the network on,** a command can connect to any remote IPv4 address, so it can send away anything it can read.
- **A process that slips out of its call on macOS.** desk ends every process a command started when the call ends, but one that forks, lets its parent exit and starts a new session can outlive the call. It stays inside the sandbox. Linux ends it with the call's process namespace.
- **When desk runs from its source with `bun run dev`,** a model's edit to an ordinary source file restarts desk with that code, outside the sandbox. The files that enforce these rules can't be edited this way. Approval before such a restart is planned (#21). An installed binary never runs the checkout.

## Chats on an agent program (Kiro, Codex, Claude Agent)

A chat can run on the owner's own agent program over ACP instead of desk's loop (`docs/spec/acp.md`). Every agent is off until the owner turns it on in Settings, Agents. The agent signs itself in, in the owner's terminal; desk never reads, copies, stores or forwards its credentials, and only runs its status command to see whether it is signed in. The agent's process runs inside desk's sandbox, and so does every command it runs and every file it writes, under a policy looser than the one for desk's own commands. The owner approved these loosenings on 2026-12-18 (decision 5):

- **The agent's state folders are writable, and its home config readable,** inside that agent's chats only: Kiro's `~/.local/share/kiro-cli` (but not its `shell` folder, which `.bashrc` sources) and `~/.kiro/{sessions, session-index, session-leases, logs, enterprise-management, cloud-cache, identities}`; Codex's `~/.codex/{sessions, log}`; Claude Agent's `~/.claude/todos`. Each agent's settings, hooks, skills and agents stay read-only, and so do the folders the owner's own unsandboxed programs load from.
- **Every command the agent runs has the network,** because the sandbox is per process and the agent needs its vendor's API. desk's card says so when the agent asks; a command the agent runs without asking gets it unasked. On macOS, localhost and local sockets stay closed; on Linux, L-4 below applies to every agent chat.
- **The agent's own credentials are readable by the commands it runs,** because they run in its sandbox. A prompt injection that makes the agent run `cat ~/.codex/auth.json` and send it out works wherever the agent runs it without asking. In a terminal, without desk, the agent can read all of home; desk's sandbox is still narrower.
- **desk's own process deletes a stale Kiro session lease** (`~/.kiro/session-leases/<id>.lease`, only one desk took, read only as a small regular file) before reloading a Kiro session, outside the sandbox.
- **desk's own process creates each missing state folder** listed above, owner-only, because the agent can't create them inside the sandbox.

desk's data folder stays hidden from every agent and its commands, and the agent's environment is desk's allowed few (no `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or desk's settings). The opt-in real tests (`test/agents/{kiro,codex,claude}-real.test.ts`) report the exact folders each agent writes, so these lists can be tightened.

**Claude Agent is for personal use only, and off by default.** It runs the owner's own unmodified Claude Code, signed in with the owner's own Claude account, for the owner's own work. Anthropic's terms don't let an app offer Claude sign-in to other people, so desk never turns it on in a desk hosted for others, and it is never offered to anyone else without Anthropic's approval.

## Open gaps in the Linux sandbox

macOS's sandbox matches file names and refuses by name; bubblewrap, which desk uses on Linux, can only bind or hide paths that exist when a command starts. CI's Linux job runs the sandbox's tests under bubblewrap, and these five are what it showed macOS does that Linux doesn't. Each is open, the owner hasn't yet decided how to close it, and their tests are skipped under bubblewrap. The numbers are those in `docs/security/audit.md`.

- **L-1: a command can read a `.env` file below the top of the workspace.** Bubblewrap hides only the `.env` files at the top that exist when the command starts.
- **L-2: a command can create a new `.env` file.**
- **L-3: a command can plant a `.git`, a `HEAD` or a `config` in a nested folder,** and git runs a planted config's `core.fsmonitor` or hooks the next time you use git there. Only the git control files that already exist in the workspace's top-level `.git` (with its worktrees and submodules) are protected.
- **L-4: with the network on, a command can reach services on localhost:** desk's own port (still session-guarded), a dev server, a database. A command with the network on shares your machine's network. Path-based unix sockets ignore network namespaces too, and only those in `/tmp`, `/run/user/$UID` and docker's socket are covered, so a socket elsewhere, such as `/run/dbus/system_bus_socket`, is reachable whether or not the network is on. **A local model server is one of those services** (Ollama, LM Studio, llama.cpp, vLLM): on Linux a command with the network on can talk to it. Ollama's API has no sign-in of its own, so such a command could pull, delete or run models. `desk doctor` says so on Linux when a local provider is set up. On macOS the sandbox denies a command localhost, with the network on or off.
- **L-5: a command can add a `commondir` to a git folder that has none,** a fresh repository's `.git` included, and git then takes its config, `core.fsmonitor` included, from the folder that file names.
- **L-7 (found in review, not by CI): a command can read your permission rules,** `$DESK_HOME/permissions.json`. Bubblewrap hides desk's data folder, then binds each protected file in it back read-only.

What you can do now: run `git config --global safe.bareRepository explicit` (it stops planted bare repositories only), don't run git in a folder a model created without reading its `.git/config` first, and keep `.env` files out of workspaces on Linux, or at the top where they are hidden. On macOS none of these applies in this form.

## Outside the sandbox

- **The browser's two secrets and the sign-in window's limits** are under "Signing in" above.
- **The page's Content-Security-Policy is a tag, not a header.** Every answer from desk's routes carries `X-Frame-Options: DENY`, `nosniff` and `no-store`, refusals included. The page itself (`/`, which holds no data) is served by Bun without them, so it checks for a frame and refuses to run inside one, and carries its policy in a `<meta>` tag (`default-src 'self'`, no inline script, no inline style attributes, no plugins, no forms; inline style elements are allowed only until xterm.js fixes issue #4445, since it writes its theme into them). A meta policy can't set `frame-ancestors`, which is why the frame check exists. That way a page on another local port can't show desk under a click of its own. In dev mode (`bun run dev`) the policy also stops Bun's hot reload from swapping a script edit into the open page, since it loads updates from a `blob:` address, so a script edit reloads the whole page; CSS edits still swap.
- **With `DESK_UNSANDBOXED=1`,** commands run without a sandbox. `desk doctor` fails, `/api/status` reports it, and the browser shows a banner.
