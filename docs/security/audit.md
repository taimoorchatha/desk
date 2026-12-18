# Security audit log

Audits run alongside the v0.1 build and never block it. Each finding is checked by a second auditor that tries to refute it. Critical and high findings get a fix package in the next wave; the rest stay here until fixed or accepted by the owner.

Status is one of: **open**, **fixed in `<sha>`**, **planned (<package>)**, **accepted** (with the owner's reason).

This file lists open weaknesses. Decide what to do with it before the repo goes public.

## Audit 1: full, at `33bf8fd` (2026-12-16)

Fable 5.2 at max effort per surface, a Fable skeptic per surface. Three surfaces finished: the HTTP front door, remote machines, and history integrity. Four did not (see "Not yet audited").

### High

| ID | Finding | Where | Fix | Status |
|---|---|---|---|---|
| A1-1 | The session cookie is sent to every port on 127.0.0.1 and is enough on its own to act as the owner. A server on another local port the owner's browser visits gets it; on Linux that includes a sandboxed command given the network. Reproduced. | `src/http/guard.ts` check | Package SH: a second, origin-scoped token sent as a header. The page keeps it in localStorage and sends it as `X-Desk-Session` (`?s=` on the live socket); the guard refuses the cookie without it. | **fixed in SH** (wave 6) |

### Medium

| ID | Finding | Where | Fix | Status |
|---|---|---|---|---|
| A1-2 | A program that holds desk's port while desk is down gets the cookie from the open tab, which still works after desk restarts; it could also leave a script in the year-long cache. | `src/serve.ts`, `src/dev.ts` answers() | Serve chunks `no-cache`; dev.ts confirms its child through link.sock; end sessions when the port was held by another program. | open |
| A1-3 | `open`, `xdg-open` and `bwrap` are found through PATH. With a workspace folder early in desk's PATH, a planted file runs instead (with the sign-in link, or in place of the Linux sandbox). Reproduced for `open`. | `src/serve.ts:254`, `src/cli/remote.ts`, `src/sandbox/bwrap.ts` | Absolute paths, as git, lsof and osascript already use; add the names to the spawn audit. | fixed in `3633c6c` for `src/cli/remote.ts` and the new `desk open`: both open links through `openInBrowser`, which runs `/usr/bin/osascript` by absolute path, and the spawn audit allows only that line. `serve.ts`'s start-up now opens through `openInBrowser` too (SF); `bwrap` is fixed: desk finds it in the system folders only |
| A1-4 | Sign-in links pass through `open`'s arguments, and macOS shows every user's arguments (`/bin/ps` is setuid). signin.md says macOS hides them. | `src/serve.ts:254`, `src/cli/remote.ts` | Keep the code out of argv (osascript on stdin, or a guarded redirect page); correct signin.md and cloud.md. | **fixed** (`3633c6c` for `desk remote open` and `desk open`, SF for `desk` and `bun run dev`): on macOS `osascript` reads the link on stdin; on Linux it is printed, never opened. signin.md and cloud.md now say macOS shows other users' arguments. `serve.ts` and `dev.ts` use `openInBrowser` too, so no program's arguments hold a code. The printed start-up line is a separate matter (signin.md open question 7). |
| A1-5 | A tunnel counts as up when anything answers on its port, and the owner's browser is then sent there. Reproduced with real ssh. | `src/machines/tunnel.ts` | Decide "up" from desk's own ssh (an echo through the pipe), then HTTP. | **fixed** (SXM): a tunnel is up only after a token written to desk's own ssh comes back through `cat`, then HTTP answers |
| A1-6 | A box chooses the laptop port it is reached on, and a removed machine's port, which is a browser origin with its cookie, is given to the next machine. | `src/machines/plan.ts`, `setup.ts` | Never reuse a port; accept a box's port only inside desk's range and as its own step. | **fixed** (SXM): a removed machine's port is never given out again, and a box's port is adopted only inside desk's range (14151-14650); otherwise the service step installs on a port this laptop chose |
| A1-7 | The "run this yourself" `sudo` steps use plain `ssh`, outside desk's pinned host key. | `src/machines/plan.ts:71,81` | Emit the command with desk's known_hosts and StrictHostKeyChecking, or print the pinned fingerprint. | **fixed** (SXM): the sudo steps carry desk's known_hosts, StrictHostKeyChecking=yes and the pinned alias |
| A1-8 | The trust card says "your own ssh hasn't seen this host" when it knows the host under another key type. | `src/machines/known-hosts.ts` yourVerdict | Answer "differs" when any key for the host exists and none matches. | **fixed** (SXM): yourVerdict answers differs when your ssh holds any key for the host and none matches |
| A1-9 | A rewind reports files as restored that it left in place. Reproduced, with the model as the cause. | `src/checkpoints/git.ts` restoreFiles, `src/http/rewind.ts` | Compare after read-tree; report only what matches. | **fixed in SXR**: `restore` compares the folder with the checkpoint again after read-tree and throws `IncompleteRewind` naming the files it restored and the ones it left; only restored files are ever reported. |
| A1-10 | A rewind that fails part-way has already changed files, and nothing is recorded. | `src/http/rewind.ts` catch | Record what changed, or make it all-or-nothing. | **fixed in SXR**: a rewind that stops part-way appends `checkpoint.restored` (files restored, `leftInPlace`, `commitBefore` so it can be undone) and a fixed-text note, then answers 409 naming the files left. |
| A1-11 | The workspace's own `.gitignore`, which the model can write, decides what checkpoints and rewind cover. | `src/checkpoints/git.ts` stageAll | Use only desk's fixed skip list; the confirm step says what a rewind won't touch. | **fixed in SXR**: `ls-files` reads only desk's own exclude file and `add` runs with `--force`, so a workspace `.gitignore` covers nothing; the confirm step names what a rewind never touches. YOLO's reason text in `src/permissions/risk-files.ts` still says "git-ignored" (guard-rail file, left for the owner). |
| A1-12 | One unreadable file turns checkpoints off for a folder, and the chat never says so. | `src/checkpoints/git.ts`, `src/loop/calls.ts` | Skip and name unreadable files; show a chat event when a step has no checkpoint. | **fixed in SXR**: `git add --ignore-errors` skips files it can't read and `snapshot` reports them (`checkpoint.created.skipped`, shown in the chat); a step with no snapshot appends `checkpoint.failed`. |

### Low

| ID | Finding | Fix | Status |
|---|---|---|---|
| A1-13 | The self-test for the sign-in peer check can turn the check off, while Settings still lists it as fixed. | Show the state in /api/status and Settings; don't open the start-up link in that state. | **fixed** (SXS): `/api/status` carries `peerCheck: "on" or "off"`; while it is off, Settings gets a loosened row, "Sign-in program check", and the start-up warning says desk doesn't open its link in a browser itself (serve.ts skips `openInBrowser`; the printed link still works). "Who counts as you" now says the check applies unless the start-up test failed. `bun run dev` opens its own tab, so `dev.ts` asks the desk it started (`GET /peer-check` on link.sock, answered once the start-up test has run) and prints the link instead when the check is off; `openSignedInTab` is tested both ways. The skipped open in `desk` itself is not covered by a test: tests run with `DESK_NO_OPEN=1`. |
| A1-14 | Settings says a content policy protects the page, but desk sends no CSP, and a few answers lack the security headers. | Add a real CSP and frame header, or reword; headers on every route. | **fixed** (SXS): every answer from desk's routes carries the three headers: the peers routes, the catch-all 404, the live socket's refusals and the start-up 503 now go through `withSecurityHeaders`. The page carries a CSP in a meta tag (`default-src 'self'`, no inline script or style, `connect-src 'self'`, no plugins, no forms). Checked in Chrome against a dev desk (the live socket streams a reply, a tab dragged to the edge splits the pane) and a non-dev desk. A meta tag can't set `frame-ancestors` and Bun serves `/` without desk's headers, so the page still refuses to run framed. **Dev mode costs hot reload's swap in place:** Bun's hot reload loads each script update from a `blob:` address, which `script-src 'self'` blocks, so a script edit under `src/web/` logs "Failed to load HMR script" and reloads the whole page (shown in headless Chromium: with the policy 2 navigations and the page's state gone, without it 0 and the state kept). CSS edits still swap. Bun's own inline unref beacon and one inline style of its build-error overlay are blocked too. EG's step 4 says to report this rather than loosen the policy; the owner decides whether dev mode may serve a page whose policy adds `blob:` to `script-src` (AA's "only as far as HMR needs"). |
| A1-15 | Four planted cookies with desk's name lock the owner out of deeper routes. | Look up all same-named cookies, or tell the page. SH removes the incentive. Done in SH: the page's token picks the session, so every same-named cookie is compared, with no cap. SH's review found the same lockout by another path: any page could send the browser to `/#s=<any token>`, whose token then replaced the page's own; the page now keeps a link's token only once desk accepts it. | **fixed in SH** (wave 6) |
| A1-16 | Signed-out sign-in routes read bodies of any size (40 MB accepted). | Cap Content-Length on signed-out routes; set maxRequestBodySize. | **fixed** (SXS): the three signed-out sign-in routes refuse a body over 4 KB with 413, and one with no Content-Length with 411, before reading any of it. Tested with a 40 MB length over a raw socket. `maxRequestBodySize` is left at Bun's default: owner routes take long messages and no size is agreed for them. |
| A1-17 | In the terminal, a box's output is printed like desk's own steps. | Prefix box lines; label the page's output box. | **fixed** (SXM): lines the box printed start with `| ` in the setup output (page and terminal); the page's output box says so |
| A1-18 | `dist/` and SHASUMS256.txt are writable from the sandbox in a self-editing workspace, and `desk remote add/update` ships what is there. | Add `dist` to GUARD_RAILS. | **fixed in SX2**: `dist` is in GUARD_RAILS, so on macOS `dist/` and SHASUMS256.txt are read-only to commands and file tools. On Linux bwrap binds only guard rails that exist, so before the first build a command can still create `dist/` (see L-6) |
| A1-19 | The changed-host-key detector matches text the other end can send. | On exit 255, compare keys, not messages. | **fixed** (SXM): on exit 255 ssh's words only prompt a probe; the host counts as changed only when it offers a key other than the pinned one (offersOtherKey), in runRemote and the tunnel |
| A1-20 | ssh.ts's runners take the program to run as a parameter, out of the spawn audit's sight. | Fix the paths inside ssh.ts; audit the runner calls. | **fixed** (SXM): a program given to a runner is refused outside a test run (programFor); the audit checks ssh.ts's two starts |
| A1-21 | A failed hash check is logged as exit 0 (the last command's code). | Record ok / waiting / failed in machine.step. | **fixed** (SXM): a failed step is never logged as exit 0, even when a clean-up after it exited 0 |
| A1-22 | Workspace file names reach the model as user-role text, line breaks included. | Encode names; cap length and count. | **partly fixed** (SXS): a rewind stores each restored file name as one plain line, hidden characters and line breaks shown as `[U+000A]`, cut at 200 characters (`restoreFiles` in `src/http/rewind.ts`, so the rewind and a branch's rewind both). Still open: the note "The command run by ... changed <path>" in `src/peers/claims.ts` puts a path into a `msg.system` unescaped, and no cap on how many names a rewind lists; both are outside the files SXS owns, and the request builder is a core primitive. |
| A1-23 | Checkpoint code follows a chat folder that has become a link. Reproduced in a race between two chats. | Refuse when the real path differs from the stored one. | fixed (SX4): checkpoint git's open() refuses a folder whose real path isn't the stored one |
| A1-24 | Redaction reaches less than its dialog says (other chats' pending peer messages, checkpoints; backup failures go to the console). | Reword the dialog; report failures to the page. | **partly fixed** (SXS): the confirm step now says what redaction covers (this chat's log, the page, later requests) and what it doesn't (copies elsewhere: a message sent to or received from another chat, or a subtask's result sent to main, each to be redacted too; files in checkpoints; what the model already received) and that a failed backup rewrite shows only in desk's terminal. Still open: reporting that failure to the page, which needs `redact()` in `src/store/redact.ts` to return it. |
| A1-25 | `desk link --tunnel` prints the box's host name into a laptop command line unchecked. | Run it through parseDest. | **fixed** (SXM): the host name goes through parseDest; a name that fails prints USER@HOST to fill in |

### Info

- **A1-26:** a desk started with another `DESK_HOME` still uses `~/.desk-checkpoints` and `~/desk-workspace`.
- **A1-27:** the loop assumes tool call ids are unique in a thread; a repeated id gives wrong pairing.
- **A1-28:** in dev mode Bun's `/_bun/` routes accept any local Host and Origin, not only desk's.
- **A1-29:** invariant 6 holds because each handler calls the guard itself, and most route files are not guard rails. Fix: wrap every route once in serve.ts and test it with no session.
- **A1-30:** on a Linux box the peer check will probably refuse links opened through the tunnel. Unproven; test on a real box.

## Audit 1b: defensive review, at `33bf8fd` (2026-12-16)

The four areas Audit 1 could not finish, redone as a defensive code review (Opus 5.5 at max effort, a second Opus reviewer per area): sandbox and tools, permissions and YOLO, web UI, secrets and build. 29 findings, all confirmed by the second reviewer.

### Critical

| ID | Finding | Where | Fix | Status |
|---|---|---|---|---|
| B-1 | A command can replace its own thread temp folder with a link; the next command is then given the link's target as writable (for example `~/.config` or `~/Library/LaunchAgents`), which runs code outside the sandbox later. Two ordinary commands, no card. Reproduced under a fake HOME. | `src/sandbox/index.ts` threadTempDir, `seatbelt.ts` | Check the temp folder is a real folder at its own path; refuse any policy folder that isn't its own real path at spawn; deny removing, renaming and replacing the roots themselves. | fixed in `42522ff`, `7a43e60`, `30b0f8a`, `3e2412f`. Tested on macOS; on Linux the first, second and fourth apply and bwrap's mount points stand in for the third, not yet run there. |

### High

| ID | Finding | Where | Fix | Status |
|---|---|---|---|---|
| B-2 | search's fallback scan (used when `rg` isn't on desk's PATH, which includes a service on Apple Silicon) reads files in desk's own process and follows a folder swapped for a link, so it can read any file the owner can. | `src/tools/search.ts` scanFiles | Read through readChecked (no-follow), or run the scan in the sandbox; add `/opt/homebrew/bin` to the service PATH. | fixed (SX3) |

### Medium

| ID | Finding | Fix | Status |
|---|---|---|---|
| B-3 | Linux: bwrap starts from `--ro-bind / /`, so sockets outside `/tmp` and `/run/user` stay reachable (system D-Bus, screen sessions, LXD), and with network on, abstract sockets too. Unproven until CI runs. | Build the root from an allow-list, or at least `--tmpfs /run` and the LXD folders. | open (needs Linux CI) |
| B-4 | The model can ask to move a chat into shared temp and socket folders (`/tmp`, `/private/var/folders`, other chats' temp folders) that the sandbox deliberately hides. | Refuse the sandbox's shared-folder list and `tmpdir()` in isOwnerOnly and workspaceProblem. | fixed (SX4, SX4R): the model can't move into a shared folder, one holding it or anything inside it, `tmpdir()` included, so no chat's temp folder and no ssh-agent folder in Linux's `/tmp`, nor `/dev` or `/proc`; nobody can pick `tmpdir()` or a folder holding it. A folder inside `tmpdir()` stays the owner's own choice |
| B-5 | Programs desk starts outside the sandbox (lsof, open, launchctl, the sign-in window) inherit what Bun loaded from `~/.env`, including the API key. | A fixed small environment for every unsandboxed spawn, as ssh.ts and git.ts do. | fixed (SX5, `9b317e6`): every unsandboxed spawn gets `smallEnv()` (`src/sandbox/small-env.ts`): a fixed system PATH and only HOME, USER, LOGNAME, TMPDIR and LANG, plus what that program needs (the sign-in window: the desktop session variables; `desk service`: the session bus). Covers lsof, launchctl, osascript, zenity, kdialog, systemctl, loginctl and doctor's ps; getconf (the user temp folder) and xcode-select run with an empty environment, ssh with its own list, and sandboxed spawns take their caller's policy. `desk dev` still starts desk itself with desk's environment, as it must. The audit test requires an env on every spawn line except dev.ts and the two lines that run under the sandbox (`sandbox/index.ts`, `checkpoints/git.ts`), and refuses `process.env` |
| B-6 | Approval cards show model-written text raw: direction overrides, zero-width and tag characters can make a command look different from what runs. | One helper that shows hidden characters as visible escapes on every card. | fixed (SX7) |
| B-7 | Owner run_command and path rules match one whole string, so another spelling or a wider command gets past a deny. | Match per segment with YOLO's planned segment reader. | fixed (YB2, `2918212`): an owner `run_command` rule is tried on the whole line, on each segment (bodies such as `bash -c '…'` and `$(…)` included) and on each program as plainly named (`sudo -u bob /usr/bin/curl x` as `curl x`), so a deny on `curl*` refuses `make && curl x`; a line the reader can't take is also split at every operator. A deny on any part refuses and an ask on any part asks. Path rules already matched the resolved real path. The review of YB2 found more spellings, now fixed (`622ab3b`, `d5d2382`, `5816cc9`): `X+=1 curl x`, `env - curl x`, `env a-b=1 curl x`, `env -S 'curl x'`, `CURL x` (curl on macOS's filesystem), and in a line the reader can't take, `{ curl x; }` and `2>/dev/null curl x`. Left open: a program behind a wrapper desk doesn't list (`script -q /dev/null curl x`, `arch -x86_64 curl x`) is matched only within its line, so `curl*` misses it where `*curl*` doesn't; and a name bound or built where a rule can't see it matches no rule: `alias c=curl` with `c x` on the next line, `hash -p /usr/bin/curl ls; ls x`, `C=curl; $C x`, and `git -c alias.p=push p` against `git push*`. YOLO's risk check asks for all of these but `hash -p` |

### Low

| ID | Finding | Fix | Status |
|---|---|---|---|
| B-8 | write_file can create a guard-rail path that doesn't exist yet by changing its letter case (macOS volumes ignore case). | Compare lowercased paths on darwin. | **fixed in SX2** on macOS: the protected and hidden path checks fold case the way APFS does (NFD, then lower, upper, lower, so ligatures and ſ match too); Linux stays case-sensitive, as its file systems are |
| B-9 | write_file creates `.git` folders, which commands are never allowed to. | Refuse a new `.git` part below the workspace. | **fixed in SX2**: a write through a `.git` folder that doesn't exist yet, in any letter case, is refused |
| B-10 | GUARD_RAILS misses files that spawn processes or decide sandbox paths (`checkpoints/git.ts`, `cli/remote.ts`, `cli/doctor.ts`, `tools/paths.ts`, `test/sandbox/`) and release files (`.github/`, `scripts/`, `install.sh`, `.npmrc`, `.gitattributes`, `.gitignore`, `dist/`). | Add them; test that every file the spawn audit allows is protected. | **fixed in SX2**: all listed files are in GUARD_RAILS and CONTRIBUTING.md; policy.test.ts checks that every src file with a spawn call is protected. Not added: `src/http/routes.ts`, `live.ts`, `credentials.ts`, `loop/asks.ts` (tonight.md O11, not in this finding) |
| B-11 | Rule matching builds a backtracking regex from each glob, so a long command can stall desk. | A linear matcher for star-only globs. | fixed (SX8, then its review): a glob is split at its stars and each run of text is found with the built-in string search (first run opens the text, last closes it, the rest in order), same results as the regex over every glob and text on small alphabets; `*curl*` on 100k characters takes 0.01 ms. A command is also split into parts before any rule is tried (`partsOf`), and each wrapper program (`sudo`, `env`, ...) copied the rest of the line, so 20,000 `sudo`s took 15 s and 1.4 GB; now only the first 32 programs of a command are expanded and a longer chain asks (a deny on any part built still refuses), 100k characters in under 100 ms |
| B-12 | A `permissions.json` link whose target is gone reads as "no rules" (fails open). | lstat first; a dangling link fails closed. | fixed (SX8): the reader throws, so no call runs until the owner restores the target or removes the link |
| B-13 | Turning on `.env` reading for one workspace drops the deny in the whole profile. | Keep the deny for `.env` outside that workspace. | fixed in `6f3a29c` (macOS; Linux never hid a `.env` outside the workspace) |
| B-14 | `~/Library/Caches` is readable, including browsers' HTTP caches. | Allow only toolchain caches. | fixed in `831d036` |
| B-15 | Linux: writeChecked empties a file before checking where the open landed. Found by CI's run at `2d7ad59`, where `race.test` emptied the test's fake `~/.ssh/config`. | Open without O_TRUNC alone would still let O_CREAT create a file outside the workspace, so instead: a Linux write opens its folder with `O_DIRECTORY\|O_NOFOLLOW`, checks it through `/proc/self/fd`, and opens the file with `O_NOFOLLOW` inside the held folder, so neither O_TRUNC nor O_CREAT can reach outside. Reads keep the check after the open. | fixed in `716faf0` (run only on macOS so far; CI's Linux job is its first real run) |
| B-16 | Only `.env*` files are hidden; key files and credentials files reach the model. | One readable list of secret file names used everywhere. | open |
| B-17 | Dev mode: page code a chat writes under `src/web/` runs inside desk's unsandboxed process on hot reload. | Protect the page's import graph from normal threads before self-editing ships. | open (M7) |
| B-18 | The quality benchmark runs model-written tests outside the sandbox with the key in its environment. | Run scoring through sandboxedSpawn with a small environment. | open |
| B-19 | A code fence's info string sets the code element's CSS classes. | Accept one word matching a language pattern. | fixed (SX7) |
| B-20 | "Always for this thread" on a network card allows network for every later command, but the card names one. | Label it "Always allow network in this chat" and badge it. | fixed (SX7) |
| B-21 | The `.env readable` mark follows the folder a chat started in, not the one it works in. | Use the current workspace. | fixed (SX7) |

### Info

- **B-22:** the change_workspace card doesn't focus Deny, though the spec says it does. Fixed (SX7): every once-only card focuses Deny.
- **B-23:** Guard rails reports limits and disabled tools as in force before RB and ER land. Being fixed as they merge.
- **B-24:** nothing stops a `.env`, key or credentials file from being committed to desk's repo; add them to `.gitignore` and the pre-commit hook (names only).
- **B-25:** install.sh checks the binary only against checksums from the same release, and nothing verifies the attestations.

## Linux gaps found by CI (2026-12-17)

The first real bwrap runs on GitHub showed what the Linux sandbox does not do that seatbelt does. SECURITY.md already discloses these; they are listed here so they are decided, not forgotten. The tests for them skip under bwrap, each skip named for its gap.

| ID | Gap | Possible fix | Status |
|---|---|---|---|
| L-1 | A command can read a `.env` below the top of the workspace (bwrap hides only top-level ones that exist when the command starts). | Find every `.env` in the workspace before the spawn, or run reads through a filter. | open, owner's call |
| L-2 | A command can create a new `.env` file. | Bind a read-only empty file at likely names, or check after the command. | open, owner's call |
| L-3 | A command can plant a `.git`, `HEAD` or `config` in a nested folder that runs when the owner next uses git there. | Refuse new git control files after each command, as seatbelt does by name. | open, owner's call |
| L-4 | With network on, a command can reach services on localhost. | A network namespace with a proxy that refuses loopback. | open, owner's call |
| L-5 | A command can add a `commondir` to a git folder that has none, such as a fresh repo's `.git`, and git then reads its config, fsmonitor included, from the folder it names. bwrap read-only binds only the git files that exist when a command starts. | Refuse a new `commondir` after each command, with L-3's check. A placeholder bind would leave an empty `commondir` on disk, which breaks git. | open, owner's call |
| L-6 | On Linux a command can create a guard rail that doesn't exist yet (`dist/`, `bunfig.toml`, `.npmrc`, `.gitattributes`) in a self-editing workspace: bwrap binds only guard rails that exist. A command could write `dist/` plus a matching SHASUMS256.txt, which `desk remote add/update` would ship. Untested on Linux. | Bind a read-only empty placeholder at each missing guard rail (an empty dist/ or file is harmless, unlike commondir), or check after the command. | open, owner's call |

## macOS gaps found by CI (2026-12-17)

The first macOS run on GitHub (macos-15, 15.8.3; the owner's Mac is 14.4) differs from the owner's Mac in what follows.

| ID | Gap | Fix | Status |
|---|---|---|---|
| CIX4-1 | Most likely with the network on (the old assertion didn't name the case, and with it off nothing is allowed to answer), `curl` inside the sandbox reached a server on 127.0.0.1 and on localhost (the test saw `TCP-OK TCP-OK`). The profile allowed all IPv4 and then denied `(remote ip4 "localhost:*")`; that deny held on macOS 14.4 and did not on 15.8. The ::1, `::ffff:127.0.0.1` and unix-socket checks held. | `src/sandbox/seatbelt.ts` leaves localhost out of the allow itself and denies it again as `ip`, `ip4`, `tcp` and `udp`. Tightening only; it changes nothing on 14.4 (the tests, with the network on and off, pass there). **Not confirmed on 15.8**: no macOS 15 machine was available, so the next macOS run on main is the check. If it still fails, the deny doesn't match loopback on 15 at all and the network-on case needs another way to keep loopback out, and SECURITY.md should say localhost is reachable on macOS 15 until then. | fix landed, awaiting CI on macOS 15 |

### Not yet audited

- **The cross-surface review** (paths that span areas, such as a remote box's output reaching a peer chat that approves a YOLO step): stopped by the model provider's safeguards; to be redone.
- **Linux:** nothing ran on Linux. CI (package IA) is the first place it will.
- **A real browser, a second OS account, a real remote box, a real launchd or systemd install:** none were used, by rule.
