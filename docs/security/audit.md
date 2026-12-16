# Security audit log

Audits run alongside the v0.1 build and never block it. Each finding is checked by a second auditor that tries to refute it. Critical and high findings get a fix package in the next wave; the rest stay here until fixed or accepted by the owner.

Status is one of: **open**, **fixed in `<sha>`**, **planned (<package>)**, **accepted** (with the owner's reason).

This file lists open weaknesses. Decide what to do with it before the repo goes public.

## Audit 1: full, at `33bf8fd` (2026-12-16)

Fable 5.2 at max effort per surface, a Fable skeptic per surface. Three surfaces finished: the HTTP front door, remote machines, and history integrity. Four did not (see "Not yet audited").

### High

| ID | Finding | Where | Fix | Status |
|---|---|---|---|---|
| A1-1 | The session cookie is sent to every port on 127.0.0.1 and is enough on its own to act as the owner. A server on another local port the owner's browser visits gets it; on Linux that includes a sandboxed command given the network. Reproduced. | `src/http/guard.ts` check | Package SH: a second, origin-scoped token sent as a header. | planned (SH, wave 6) |

### Medium

| ID | Finding | Where | Fix | Status |
|---|---|---|---|---|
| A1-2 | A program that holds desk's port while desk is down gets the cookie from the open tab, which still works after desk restarts; it could also leave a script in the year-long cache. | `src/serve.ts`, `src/dev.ts` answers() | Serve chunks `no-cache`; dev.ts confirms its child through link.sock; end sessions when the port was held by another program. | open |
| A1-3 | `open`, `xdg-open` and `bwrap` are found through PATH. With a workspace folder early in desk's PATH, a planted file runs instead (with the sign-in link, or in place of the Linux sandbox). Reproduced for `open`. | `src/serve.ts:254`, `src/cli/remote.ts`, `src/sandbox/bwrap.ts` | Absolute paths, as git, lsof and osascript already use; add the names to the spawn audit. | open |
| A1-4 | Sign-in links pass through `open`'s arguments, and macOS shows every user's arguments (`/bin/ps` is setuid). signin.md says macOS hides them. | `src/serve.ts:254`, `src/cli/remote.ts` | Keep the code out of argv (osascript on stdin, or a guarded redirect page); correct signin.md and cloud.md. | open |
| A1-5 | A tunnel counts as up when anything answers on its port, and the owner's browser is then sent there. Reproduced with real ssh. | `src/machines/tunnel.ts` | Decide "up" from desk's own ssh (an echo through the pipe), then HTTP. | open |
| A1-6 | A box chooses the laptop port it is reached on, and a removed machine's port, which is a browser origin with its cookie, is given to the next machine. | `src/machines/plan.ts`, `setup.ts` | Never reuse a port; accept a box's port only inside desk's range and as its own step. | open |
| A1-7 | The "run this yourself" `sudo` steps use plain `ssh`, outside desk's pinned host key. | `src/machines/plan.ts:71,81` | Emit the command with desk's known_hosts and StrictHostKeyChecking, or print the pinned fingerprint. | open |
| A1-8 | The trust card says "your own ssh hasn't seen this host" when it knows the host under another key type. | `src/machines/known-hosts.ts` yourVerdict | Answer "differs" when any key for the host exists and none matches. | open |
| A1-9 | A rewind reports files as restored that it left in place. Reproduced, with the model as the cause. | `src/checkpoints/git.ts` restoreFiles, `src/http/rewind.ts` | Compare after read-tree; report only what matches. | open |
| A1-10 | A rewind that fails part-way has already changed files, and nothing is recorded. | `src/http/rewind.ts` catch | Record what changed, or make it all-or-nothing. | open |
| A1-11 | The workspace's own `.gitignore`, which the model can write, decides what checkpoints and rewind cover. | `src/checkpoints/git.ts` stageAll | Use only desk's fixed skip list; the confirm step says what a rewind won't touch. | open |
| A1-12 | One unreadable file turns checkpoints off for a folder, and the chat never says so. | `src/checkpoints/git.ts`, `src/loop/calls.ts` | Skip and name unreadable files; show a chat event when a step has no checkpoint. | open |

### Low

| ID | Finding | Fix | Status |
|---|---|---|---|
| A1-13 | The self-test for the sign-in peer check can turn the check off, while Settings still lists it as fixed. | Show the state in /api/status and Settings; don't open the start-up link in that state. | open |
| A1-14 | Settings says a content policy protects the page, but desk sends no CSP, and a few answers lack the security headers. | Add a real CSP and frame header, or reword; headers on every route. | open |
| A1-15 | Four planted cookies with desk's name lock the owner out of deeper routes. | Look up all same-named cookies, or tell the page. SH removes the incentive. | open |
| A1-16 | Signed-out sign-in routes read bodies of any size (40 MB accepted). | Cap Content-Length on signed-out routes; set maxRequestBodySize. | open |
| A1-17 | In the terminal, a box's output is printed like desk's own steps. | Prefix box lines; label the page's output box. | open |
| A1-18 | `dist/` and SHASUMS256.txt are writable from the sandbox in a self-editing workspace, and `desk remote add/update` ships what is there. | Add `dist` to GUARD_RAILS. | open |
| A1-19 | The changed-host-key detector matches text the other end can send. | On exit 255, compare keys, not messages. | open |
| A1-20 | ssh.ts's runners take the program to run as a parameter, out of the spawn audit's sight. | Fix the paths inside ssh.ts; audit the runner calls. | open |
| A1-21 | A failed hash check is logged as exit 0 (the last command's code). | Record ok / waiting / failed in machine.step. | open |
| A1-22 | Workspace file names reach the model as user-role text, line breaks included. | Encode names; cap length and count. | open |
| A1-23 | Checkpoint code follows a chat folder that has become a link. Reproduced in a race between two chats. | Refuse when the real path differs from the stored one. | open |
| A1-24 | Redaction reaches less than its dialog says (other chats' pending peer messages, checkpoints; backup failures go to the console). | Reword the dialog; report failures to the page. | open |
| A1-25 | `desk link --tunnel` prints the box's host name into a laptop command line unchecked. | Run it through parseDest. | open |

### Info

- **A1-26:** a desk started with another `DESK_HOME` still uses `~/.desk-checkpoints` and `~/desk-workspace`.
- **A1-27:** the loop assumes tool call ids are unique in a thread; a repeated id gives wrong pairing.
- **A1-28:** in dev mode Bun's `/_bun/` routes accept any local Host and Origin, not only desk's.
- **A1-29:** invariant 6 holds because each handler calls the guard itself, and most route files are not guard rails. Fix: wrap every route once in serve.ts and test it with no session.
- **A1-30:** on a Linux box the peer check will probably refuse links opened through the tunnel. Unproven; test on a real box.

### Not yet audited

- **The sandbox and tools, permissions and YOLO, self-editing and the web UI, secrets and supply chain, and the cross-surface review:** stopped by the model provider's safeguards partway through. Being redone as a defensive code review.
- **Linux:** nothing ran on Linux. CI (package IA) is the first place it will.
- **A real browser, a second OS account, a real remote box, a real launchd or systemd install:** none were used, by rule.
