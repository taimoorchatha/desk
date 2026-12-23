# desk

A self-hosted AI agent workspace: you talk to it in a browser, it acts through tools, and it can edit itself. Bun 1.4.5 + TypeScript + SQLite + React. Licence Apache-2.0, by Taimoor Chatha.

**Read `docs/principles.md` first.** The core tenet: desk has no fixed shape. A small core runs the mechanism; everything else, even what we ship, is an optional, replaceable package; everything is easy to configure and modify, by the owner or by desk itself, and every change can be undone. When a spec conflicts with the principles, the principles win.

Then read the current spec, `docs/spec/release-v0.1.md`. Shared types live in `src/types.ts`.

When you build a feature, write it as if it were already a package: its own files, registered through one list, with no reach into other features' internals.

## Code rules (the owner must be able to read every line)
- Plain, linear code. Early returns. Name complex conditions with variables.
- Comments only for *why* or a bird's-eye view, never *what*.
- No new dependency without the owner's approval. No abstractions used once.
- No file over 500 lines. No cap on commit size (the owner dropped the 150-line rule on 2026-12-19; this overrides any global diff-size cap): one feature step per commit, with green tests.
- Bun-specific APIs stay in `src/store/`, `src/http/` and process-spawning code.
- Validate at the boundaries (HTTP bodies, model output, files); trust internal calls.

## desk invariants (never break these)
1. **The event log is the truth.** Every state change is an event appended through `appendEvent`. Projections are rebuilt from the log.
2. **History is append-only.** Never edit or delete an earlier event. A thread's system prompt is fixed at `thread.created`. Assistant content is stored exactly as the API returned it.
3. **The request builder is pure.** Same events in, same bytes out. Request N must be a prefix of request N+1, except across a redaction or a compaction (docs/spec/compaction.md), each recorded as an event.
4. **One owner for reply state** (`src/loop/reply.ts`). Nothing else tracks whether a thread is running.
5. **Nothing whose cost grows with history runs on the request path.**
6. **Security:** bind to 127.0.0.1; every HTTP and WebSocket request passes the Host/Origin/session guard; never render model or tool output as HTML. Three exceptions skip the guard:
   - the static `/` bundle, which holds no data; everything it fetches is guarded;
   - in dev mode, Bun's `/_bun/` hot-reload routes, where Bun checks Host and Origin but not the session;
   - `$DESK_HOME/link.sock`, the unix socket `desk link` uses, guarded by its file mode (0600 inside the 0700 data folder).

   `/setup` and the three sign-in routes (`/api/signin`, `/api/signin/state`, `/api/signin/cancel`) pass the Host, Origin and JSON checks but need no session, because they are how a session is made. Their handlers call `guard.checkSignedOut`, never the path. `/setup` takes a one-time link code; `/api/signin` is rate-limited per asking program, and only the owner's answer in desk's window signs anyone in; `state` and `cancel` act only on a request named by its unguessable 64-hex id.

   `GET /auth/callback`, where the browser comes back after the OAuth sign-ins desk starts (ChatGPT, connectors), is the fourth route that needs no session (the owner approved it on 2026-12-18, for both). Its handler (`src/http/oauth-callback.ts`) calls `guard.checkSignedOut` for the Host check, then needs the one-time state of a pending sign-in that the owner's session started within 10 minutes and that is still live; the state works once, and PKCE binds the code to a verifier that never leaves desk. It never makes a desk session or sets a cookie.

## Commands
- `bun install`
- `bun run dev`: run desk with data in `~/.desk-dev/`, outside the repo (uses `DESK_LLM=fake` if no Anthropic credentials)
- `bun run dev link`: print a fresh sign-in link for the running dev desk
- `bun test`: all tests, offline, on the fake model
- `bun run typecheck`
- `bun src/main.ts doctor` (`desk doctor` when installed): check the sandbox, model, port, data folder and toolchain
- `bun run build [target]`: build the binaries and `SHASUMS256.txt` into `dist/`

## Commits
Conventional commits (`feat(store): ...`), the why in the body. Run tests and typecheck first.

## Issues, forks and getting work back here
Work may be built in a private fork of this repo. Wherever it's built, it lands here the same way:
1. **An issue here first.** Every feature or fix gets an issue on `taimoorchatha/desk`, written generically: what's wrong and what to build, with nothing private (no hosts, employers, people, chat titles, screenshots of private data).
2. **A branch from this repo's `main`,** never from the fork's own history, so its commits apply here unchanged. Commits reference the issue (`taimoorchatha/desk#N`) and hold nothing private either: code, tests, specs and commit messages are all public-ready.
3. **A PR in the fork** that references the issue, while the change is tried out there.
4. **The same commits, as a PR here.** No rewrite, no squash into a different shape. Once it merges here, the issue closes.
5. **The fork follows.** Its `main` fast-forwards to this `main`, and its PR closes as merged upstream. The fork carries no commits of its own; a fix made there that isn't here yet is a branch waiting for step 4.

Anything specific to one machine (deploy scripts, host names, tunnels, private settings) lives outside the repo, never in a commit.
