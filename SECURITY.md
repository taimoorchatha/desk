# Security

## Reporting a problem

Report a vulnerability privately through GitHub: the repository's **Security** tab, then **Report a vulnerability**. Please don't open a public issue, and please give a way to reproduce it.

## What's in scope

- **The browser guard:** anything that lets another web page, another site or another local program read or change desk without a signed-in session. That includes the sign-in links and `desk link`.
- **The sandbox:** a command the model runs that writes outside its workspace and temp folder, reads something hidden (your home folder, desk's data, `~/.ssh`), reaches the network while it's off, or reaches localhost or a local socket at all. Anything beyond the allowances listed below counts.
- **The file tools and permission rules:** a tool call that escapes the workspace, writes a protected file, or runs without the permission the rules require. A model that changes a rule.
- **Keys and history:** an API key reaching the browser, a log or the event history; redacted text that can still be read through desk.
- **`install.sh`:** installing anything whose checksum doesn't match.

Out of scope: the allowances below, which are known; anything that needs your user account already; running with `DESK_UNSANDBOXED=1`; and the fake model.

## The threat model in six lines

1. desk runs as you, on your machine, listening only on 127.0.0.1; you and your user account are trusted.
2. The model is not trusted, and neither is anything it reads, since a file or a web page can carry instructions (prompt injection).
3. So every command the model runs is confined by the operating system, and the file tools apply the same rules in process.
4. Other web pages and other local programs are not trusted, so every request that reads or changes anything must carry the right host, origin and session.
5. The history is append-only, so the model's past is never rewritten behind its back; redaction is the one, recorded, exception.
6. YOLO mode, which stops desk asking before work in a chat's folder, can be turned on only by the owner, from the page. The sandbox is still the boundary, and the risk check on commands is a speed bump: code a command runs that the check can't see, such as `npm test`, a script the model wrote or `python -c`, gets past it (a command it can't parse asks); so network is a separate, red choice, and rewind can't undo git-ignored files, `node_modules`, `dist`, `build` or `.venv` folders, the folder's own `.git` or anything sent over the network.

## What the default sandbox still allows

These are known, and each is a deliberate trade-off or an open issue.

- **Reading everything outside your home folder.** That includes all of `/tmp` and `$TMPDIR`, so a thread's commands can read other threads' temp folders and other programs' temp files, and everything under `/Volumes` (#18).
- **Reading other programs' command lines and start-up environment.** On macOS a command can ask the kernel for the arguments and environment any of your processes started with (`KERN_PROCARGS2`), and no sandbox rule blocks it. Issue #19 named only command lines; a later audit read desk's own start-up environment from inside the sandbox, secrets included. So any secret exported in the shell that starts desk, or any program you run, can be read. **Don't export secrets in that shell.** Connect the model in the browser, or with `ant auth login`. From a checkout, `bun run dev` keeps `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` out of desk's environment and loads `~/.env` into memory only, but passes every other variable on.
- **Toolchain folders in your home folder are readable:** `~/.bun`, `~/.cargo`, `~/.rustup`, `~/.nvm`, `~/.npm`, `~/.cache`, `~/.local/bin`, `~/.local/share/pnpm`, `~/.gitconfig`, and anything in `DESK_READABLE`. A token cached in one of these can be read.
  - **On macOS, eleven toolchain caches in `~/Library/Caches`** are readable too: `Homebrew`, `pip`, `go-build`, `pnpm`, `Yarn`, `node-gyp`, `ms-playwright`, `typescript`, `deno`, `org.swift.swiftpm`, and macOS's own `python3`'s bytecode of `/Applications` and `/Library` (`com.apple.python/Applications` and `com.apple.python/Library`), which holds Xcode's standard library. The rest of that folder is not, and a command can't list it. Bun's cache (`bun`) and the rest of `com.apple.python` hold compiled copies of source files from any folder Bun or `python3` ran, hidden ones included, with any secret written in them, so they stay unreadable. The cost: a sandboxed `bun` transpiles every large file again on each run (`bun test test/web/threads.test.tsx` took 308 ms instead of 231 ms). Browsers keep copies of the pages you visited there, and other apps keep their data there. A tool whose cache isn't on the list (Poetry, CocoaPods) can't read it until you add its folder to `DESK_READABLE`.
  - **Browsing data in `~/.cache`.** `~/.cache` is readable whole. On Linux, browsers keep their caches there (`~/.cache/mozilla`, `~/.cache/google-chrome`, `~/.cache/chromium`), so a command can read copies of pages you visited. Add those folders to `DESK_HIDE` to hide them. Browser profiles themselves (history, cookies, saved passwords) are elsewhere in home and are not readable.
- **macOS system services.** Commands can look up every system service except the clipboard.
- **Commands and file edits in the workspace run without asking.** Only the network asks first.
- **With the network on,** a command can connect to any remote IPv4 address, so it can send away anything it can read.
- **A process that slips out of its call on macOS.** desk ends every process a command started when the call ends, but one that forks, lets its parent exit and starts a new session can outlive the call. It stays inside the sandbox. Linux ends it with the call's process namespace.
- **On Linux, only `.env` files at the top of the workspace and git control files that already exist when a command starts are protected,** because bubblewrap can't match names. The git files covered are those in the workspace's top-level `.git`, with its worktrees and submodules. A command can create a new `.git` or a nested `.env`, and git runs a planted `.git/config`'s fsmonitor or hooks when you run git in that folder. A command can also add a `commondir` to a git folder that has none, the top-level `.git` included, and git then takes its config from the folder that file names. `git config --global safe.bareRepository explicit` stops planted bare repositories only. CI's Linux job runs the sandbox's tests under bubblewrap, except those of protections only macOS has.
- **On Linux, localhost and some local sockets are reachable.** With the network on, a command shares your machine's network, so it can reach any service on 127.0.0.1: desk's own port (still session-guarded), a dev server, a database. Path-based unix sockets ignore network namespaces, and only those in `/tmp`, `/run/user/$UID` and docker's socket are covered, so sockets elsewhere, such as `/run/dbus/system_bus_socket`, are reachable whether or not the network is on.
- **When desk runs from its source with `bun run dev`,** a model's edit to an ordinary source file restarts desk with that code, outside the sandbox. The files that enforce these rules can't be edited this way. Approval before such a restart is planned (#21). An installed binary never runs the checkout.

## Outside the sandbox

- **Sign-ins never expire,** and there's no sign-out yet (#11).
- **The session cookie goes to every port on 127.0.0.1,** as browsers do for cookies, so another local server you open in the same browser receives it.
- **desk sets no Content-Security-Policy yet,** and a page served from another local port could show desk inside a frame.
- **With `DESK_UNSANDBOXED=1`,** commands run without a sandbox. `desk doctor` fails and `/api/status` reports it; the browser doesn't show a banner for it yet.
