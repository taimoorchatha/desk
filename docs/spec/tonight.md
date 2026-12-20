# Tonight's build plan (2026-12-16, owner away)

Status: EC, ED, EF, EH (db.ts half), EI and EJ are merged; O1, O2 and O3 wait on owner-review branches; the rest follows "Unified build order" at the end. Decisions marked **taken while away** follow the owner's standing rule: take a spec's recommended answer, record it, and keep it reversible.

Sources: six gap audits of main as of the code-quality spec, 2026-12-16 (principles, plan and Done-means, web UI, performance, security, owner and contributor experience). Duplicates are merged. Work already covered by S, Y, AB, AC, editing.md or quality.md is dropped (the list is at the end). I checked the top claims by reading the code (see "Verified"). The audits' timings are their own measurements; I didn't re-run them.

## Before anything: wave 0 and the rules for builders

**Wave 0 is a precondition, not tonight's work.** S, Y and AB are built but not merged (branches `worktree-wf_18fbd419-24c-1`, `-2` and `-3`). Between them they touch most hot files: `routes.ts`, `types.ts`, `app.tsx`, `web/store.ts`, `slots.tsx`, `chat.tsx`, `tools.tsx`, `redact.ts`, `live.ts`, `reply.ts`, `asks.ts`, `rules.ts`, `serve.ts`, `events.ts` and `request.ts`. Merge all three into main before wave 1 branches. Then every package below branches from that main.
- **If wave 0 is late,** only EC, ED, EF, EH (its `db.ts` half), EI and EJ can start, because they avoid those files.
- **AC isn't built yet.** It adds sidebar marks and a chat header. Build it after EE (wave 1), into the threads and chat-view packages EE creates. It puts its peer-mode setting in EM's Settings page (wave 2).
- **`docs/spec/editing.md` is untracked in the main checkout,** and `scripts/docs-page.ts` has uncommitted edits there. Builders in worktrees won't see either. Commit editing.md before anyone builds CF, CK or CL. Leave docs-page.ts alone.

**Rules for every package:**
- **Size:** one feature step per commit, with green tests. (The 150-line cap was dropped on 2026-12-19.)
- **Each commit:** tests and typecheck green. Use conventional commits, with the why in the body. Put `Fixes #N` in the commit that fixes an issue.
- **Test load:** 29 worktrees share this Mac, and the suite already times out under load (the ps scans, which CF removes). While working, run the affected test files. Before each commit, run the full suite with `bun test --timeout 20000`.
- **Never edit a guard-rail file:** `src/sandbox/`, `src/permissions/`, `src/http/guard.ts`, `src/http/link.ts`, `src/dev.ts`, `src/main.ts`, `src/serve.ts`, `src/config.ts`, `package.json`, `bun.lock`, `bunfig.toml`, `.githooks/`. Importing from them is fine. Anything that needs an edit there is in "Needs the owner".
- **No new dependency.** No new core primitive without the owner either: the request builder, `appendEvent` and the model adapters.
- **CSS:** new CSS goes in a `.css` file next to the module that uses it, imported by that module. I checked that Bun 1.4.5 bundles CSS imported from a module into the page, and that `bun test` accepts the import. Only the package named in a wave may edit `src/web/styles.css`.
- **Shared types:** `src/types.ts` and the slot prop types change only additively, and the commit body reports the change.
- **File ownership:** within a wave, no two packages edit the same file. The ownership table lists who owns what.
- **After each wave:** the orchestrator merges the packages one at a time, running the full suite and typecheck after each merge, then runs the `show-docs` skill if any docs changed.

## Ranked summary

| Rank | Package | What | Pri | Wave | Commits |
|---|---|---|---|---|---|
| 1 | EA | Live replay never drops events past 16 MB | P0 | 1 | 1 |
| 2 | ED | Tests stop flaking on shared temp folders | P0 | 1 | 1 |
| 3 | EB | Browser store replays in linear time, one render at sync | P0 | 1 | 1 |
| 4 | EK | A streamed token re-renders only the live reply; standing perf test; thinking line | P0 | 2 | 4 |
| 5 | EC | Markdown memoised, entities fixed (#12), copy buttons | P1 | 1 | 2 |
| 6 | EE | Thread list and chat view become packages; core slots; failed packages contained | P1 | 1 | 4 |
| 7 | EL | Rename, archive, one label everywhere, one-click new thread, narrow drawer | P1 | 2 | 5 |
| 8 | EG | CSP, nosniff, no-store, refuse to run framed | P1 | 1 | 1 |
| 9 | EH | Redacted secrets leave the WAL and the backup | P1 | 1 | 1 |
| 10 | EF | doctor: right advice, workspace check, exported secrets named | P1 | 1 | 2 |
| 11 | EN | Drafts survive reloads, Send button, plain error messages | P1 | 2 | 2 |
| 12 | EM | Settings page and its Packages and Connection sections | P1 | 2 | 2 |
| 13 | ER | `~/.desk/settings.json`: defaults, tools and packages off, versions | P1 | 3 | 3 |
| 14 | EU | Search across threads (a package, FTS5) | P1 | 4 | 2 |
| 15 | ES | Command palette, keybinding slot, Esc stops | P1 | 3 | 3 |
| 16 | ET | A lost connection to desk is shown | P1 | 3 | 1 |
| 17 | EO | Diff displays stored trimmed, right for large files | P2 | 3 | 1 |
| 18 | EP | Rebuild every projection from the log, with a test | P2 | 3 | 1 |
| 19 | EZ | Disconnect a saved key | P2 | 3 | 1 |
| 20 | EQ | A dev drain waits for a rewind in progress | P2 | 2 | 1 |
| 21 | EI | Bytecode binaries; install.sh in the release | P2 | 1 | 1 |
| 22 | EJ | X: README, SECURITY, CONTRIBUTING, notices; golden paths for U, V, AA; spec drift | P1 | 1 | 2 docs |
| 23 | EV | Contrast, focus ring, package CSS out of the core sheet, theme slot | P2 | 4 | 3 |
| 24 | EW | Chat polish: jump to latest, times, empty thread, live region, show thinking | P2 | 4 | 2 |
| 25 | EY | UAT on the compiled binary, runs.md, as-built notes, issues | P0 | 4 | docs |

That is about 47 code commits and 3 docs commits, in four waves.

## Wave 1 (after wave 0; all parallel)

### EA: live replay that never drops (1 commit, `src/http/live.ts`)
**Problem (verified):** `send()` ignores what `ws.send` returns, `goLive` replays the whole log in one synchronous turn, and nothing sets a backpressure limit, so Bun's 16 MB default applies. The audit measured a 17.6 MB log: 9,202 of 9,228 events arrived, `synced` never came, and the socket stayed open. Every page load then hides the newest history. By the owner's dev log's averages, that is about 2,700 tool calls of use.

**Spec:**
1. **Pace the replay.** `LiveSocket` gains `replayCursor`. `pump(ws)` loops: read `eventsAfter(cursor, REPLAY_BATCH)` and send each event.
   - **At the end of the log** (a short batch), send `synced`, the snapshots, and subscribe to the bus, all in that same synchronous turn. That keeps today's no-gap guarantee.
   - **When the socket is backed up** (`ws.getBufferedAmount()` over the high-water mark, default 1 MB, injectable through `LiveDeps` for tests), return. The handler's `drain(ws)` calls `pump` again.
   - **If the socket closed,** `pump` stops.
2. **Live frames:** if `ws.send` returns 0 (dropped), close with code 1013, so the client reconnects from its cursor. A return of -1 (queued) is fine.
3. **Backstop:** set `backpressureLimit: 16 MB` and `closeOnBackpressureLimit: true` on the `websocket` handler object, which lives in live.ts, so serve.ts isn't touched.

**Tests:**
- **Fake socket:** `getBufferedAmount` keeps rising until `drain` is called. Replaying 3,000 events delivers every cursor exactly once, in order, then `synced`, then live frames.
- **Appends mid-replay:** events appended between drains arrive, and none is doubled after the subscription.
- **Dropped frame:** a live frame whose send returns 0 closes the socket.
- **Real server:** with the high-water mark at 64 KB, a 2 MB log arrives in full and `synced` is sent.

### ED: tests that don't trip over each other (1 commit, tests only)
**Problem (verified):** fixed temp folder names, and each file's `afterAll` deletes its folder. The names are `threadTempDir("t-sandbox")` in spawn.test.ts:27, `"t-bwrap"` in bwrap.test.ts:21, `"t-policy"` in policy.test.ts:87, and `desk-t` in run-command.test.ts:113. Two concurrent runs delete each other's folders. The audit reproduced 2 failures in 4 staggered runs.

**Spec:**
- Suffix each id with `${process.pid}`, and update the expected paths.
- Add a gate for CI: when `DESK_REQUIRE_SANDBOX=1`, the sandbox and bwrap test files fail with "sandbox required but unavailable" instead of skipping.

**Tests:** four `bun test test/sandbox/spawn.test.ts` runs started 1 s apart all pass (run by hand; log it in the commit body). With `DESK_REQUIRE_SANDBOX=1` and the sandbox faked as missing, the file fails.

### EB: the browser store replays in linear time (1 commit, `src/web/store.ts`)
**Problem (verified):** `applyEvent` copies the events Map and the thread's array for every event (store.ts:54-55), and it notifies per frame. So replay costs O(n²) and React renders once per replayed event. The audit measured a 150-turn thread at 10.8 s to show, with a 4 s main-thread block. With notifications held until sync and Markdown memoised, it took 0.24 to 0.32 s.

**Spec:**
1. **Before the first `synced`:** append into per-thread arrays in place and keep a mutable working threads Map. Record which threads were touched, and notify nobody. `event.redacted` handling from S must work in this phase too.
2. **On the first `synced`:** copy each touched array once (new identity), build new Maps, and notify `threads`, each touched `thread:<id>`, and `synced` once.
3. **After that:** copy-on-write and per-event notification as today. Small reconnect replays take this path.
4. **Add `useRunning(store, id): boolean`.** It subscribes to `threads` but returns a boolean, so another thread's events don't re-render a pane. EK uses it.

**Tests:**
- Replaying 20,000 events before sync notifies each listener once.
- Time grows linearly: 20k events take under 5 times the time of 5k.
- A component subscribed before sync sees the data after it.
- After sync, each event notifies as before. Cursor de-duplication on reconnect is unchanged.
- `useRunning` doesn't re-render when another thread changes.

### EC: Markdown that renders once, reads right, and copies (2 commits)
**Files:** `src/web/markdown.tsx`, new `src/web/markdown.css`, `src/web/packages/chat.tsx`, `src/web/packages/tools.tsx`, `test/web/markdown.test.tsx`, `test/web/timeline.test.tsx`, new `test/web/copy.test.tsx`.

**Commit 1: memo and entities.**
- `Markdown` becomes `memo`, and the lexed tokens are `useMemo`'d on `text`. markdown.tsx:8 lexes on every render today.
- Decode HTML entities (named ones and `&#…;`) wherever marked hands back escaped text. Test each token type against a raw string with `& < > " '`, and never use innerHTML. Fixes #12.

**Commit 2: copy.**
- A `CodeBlock` shows the language name and a Copy button (`navigator.clipboard.writeText`, then "Copied" for 1.5 s).
- A Copy button on each reply copies its raw Markdown (chat.tsx `Reply`), and one on command output copies stdout and stderr (tools.tsx).
- No syntax highlighting: that needs a dependency (owner list).

**Tests:**
- A memoised Markdown doesn't lex again when the same text renders twice (spy on `marked.lexer`).
- `&amp;` shows as `&`, and `<b>` still shows as text.
- With the clipboard stubbed, each Copy button writes the right text.

### EE: the thread list and chat view become packages (4 commits)
**Problem (verified):**
- Sidebar, Chat, `displayOrder`, Composer and the fake-model banner live in app.tsx and are handed to shells as props. ShellProps' own comment says "until they become packages of their own".
- The core also reaches into the connect package: the `#connect` link at app.tsx:31 and the redirect at :94.
- packages/index.ts:11 registers packages with no try/catch, so one bad package blanks the page.
- slotDefs lacks six of the eleven core slots in ui-packages.md.

**Files:**
- `src/web/app.tsx`, `src/web/slots.tsx`, `src/web/packages/index.ts`, `src/web/packages/panes/shell.tsx`, `src/web/packages/connect.tsx`;
- new: `src/web/api.ts` (postJson), `src/web/packages/threads/`, `src/web/packages/chat-view/` (`chat.tsx`, `composer.tsx`, `index.ts`);
- the web tests that render App or the shell: `app`, `shell`, `panes-shell`, `connect`, `slots`, `status`, `controls`.

**Commit 1: the core slots and the threads package.**
- Define the six missing core slots:
  - `panel`: many, keyed by `kind`;
  - `command`, `keybinding`, `settings.section`, `theme` and `status`: many.
  - Prop types go next to the existing ones.
- Move `Sidebar` and `threadLabel` into the `threads` package, which fills `panel` with `kind: "threads"`. PageView, SingleChat and the panes shell render `<Slot name="panel" keyedBy="threads">`.

**Commit 2: Chat and `displayOrder` move to `chat-view`,** which fills `panel` with `kind: "chat"`, props `{store, thread, autoFocus}`. This is Z's "a tab holds an item; other kinds come through the panel slot". ShellProps loses `Sidebar` and `Chat`.

**Commit 3: Composer moves to `chat-view/composer.tsx`,** unchanged.

**Commit 4: connect owns its banner, and failures are contained.**
- The connect package contributes a `status` item: the fake-model banner, plus `useConnectOnStart` inside that component. App renders `<Slot name="status">` where the banner was. The dev restart banners stay in core.
- Each `register` call in packages/index.ts runs in a try/catch. A failure goes into an exported `failedPackages: {id, error}[]`, and registration continues.
- Stub `matchMedia` in connect.test.tsx's `beforeEach`, and assert that the shell rendered. Today the tests pass against a crashed shell.

**Tests:**
- The app renders a usable page with each of `threads`, `chat-view`, `connect`, `panes`, `chat` and `tool-timeline` unregistered in turn. Each one leaves a fallback or nothing, never a blank page or a throw.
- A package whose register throws leaves the others working and is listed in `failedPackages`.
- All existing app, shell and panes tests pass unchanged in behaviour.

### EF: doctor tells the truth (2 commits, `src/cli/doctor.ts`, `test/cli/doctor.test.ts`)
**Commit 1: advice and checks.**
- **Model advice:** `MODEL_FIX` depends on how desk runs. A compiled binary never reads `~/.env` (verified: built with `--no-compile-autoload-dotenv`).
  - **Binary:** "start desk and paste a key on the connect screen, export ANTHROPIC_API_KEY in the shell that starts desk, or run `ant auth login`".
  - **From a checkout:** the same, plus `~/.env`.
- **Sign-in errors:** the SDK's "Could not resolve authentication method…" becomes "not signed in".
- **New workspace check:** the default workspace exists, is a folder, and passes `workspaceProblem`.
- **Data folder:** when DESK_HOME is a file, the check says "is not a folder", not "chmod 700".

**Commit 2: exported secrets.** A check lists, by name only, every environment variable matching `/(SECRET|TOKEN|PASSWORD|CREDENTIAL|_KEY)$/i`, and it fails.
- **Why it fails:** the security audit read the running dev desk's environment from inside desk's own sandbox through KERN_PROCARGS2, including STRIPE_SECRET and NPM_TOKEN. No Seatbelt rule blocks that.
- **Its fix text:** "unset these in the shell that starts desk; every program started from that shell exposes them to sandboxed commands; use the connect screen for the model key".

**Tests:**
- A fake `STRIPE_SECRET` is flagged by name, and its value appears nowhere in the output.
- Each advice text matches its run mode.
- A workspace under a file fails with a plain reason.

### EG: security headers and a CSP (1 commit)
**Files:** `src/web/index.html`, `src/web/main.tsx`, new `src/web/framed.ts`, `src/http/routes.ts` (only the `guarded()` wrapper), `src/http/credentials.ts`, new `test/http/headers.test.ts`.

**Problem (verified):** no CSP, no nosniff and no frame guard anywhere. Because SameSite treats any port on 127.0.0.1 as the same site, a page on another local port can frame desk and clickjack Allow.

**Spec:**
1. **Meta CSP** in index.html: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'`.
2. **Refuse to run framed.** `framed.ts` exports `isFramed(win)`. When it's true, main.tsx writes "desk can't be shown inside another page" and doesn't render. A meta CSP ignores `frame-ancestors`, which is why this check exists.
3. **Response headers.** `guarded()` and the credential routes set `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` and `X-Frame-Options: DENY` on every response, refusals included.
4. **Check in Chrome before committing:**
   - the live socket connects under `connect-src 'self'`;
   - pane drag and drop works;
   - in `bun run dev`, editing a file under src/web still hot-reloads.
   - If HMR breaks, stop and report. Don't loosen the CSP.

**Not covered:** `/api/status` (in serve.ts) and the static `/` answering any Host. Both are owner list O13.

**Tests:** the headers are on a guarded 200 and on a 401. `isFramed` returns true for a window whose top isn't itself. The built index.html carries the CSP.

### EH: redaction leaves no copy on disk (1 commit)
**Files:** `src/store/db.ts`, `src/store/redact.ts`, `test/store/redact-files.test.ts`.

**Problem:** the audit found a redacted secret still in `desk.db-wal` while desk ran, and redaction never touches `desk.db.backup`. I verified that openDb sets no `secure_delete`.

**Spec:**
1. `openDb` sets `PRAGMA secure_delete = ON`.
2. After a redaction's transaction, run `PRAGMA wal_checkpoint(TRUNCATE)`.
3. **The backup.** If `${db.filename}.backup` exists and holds the target event, apply the same rewrite there, without publishing, then close it. If that fails, print a warning naming the file and keep it. **Taken while away:** the pre-migration backup is never deleted automatically.

**Tests:** append a secret, take a backup through `migrate`, then redact. Reading the raw bytes of `desk.db`, `desk.db-wal` and `desk.db.backup` finds no secret.

### EI: faster binaries, and install.sh in the release (1 commit)
**Files:** `scripts/build.ts`, `.github/workflows/release.yml` (upload step only), `test/scripts/build.test.ts`, and the build-self line in `docs/spec/m7.md`.

**Spec:**
- Add `--bytecode --format=esm` to `compile()`. The audit measured start-up to the setup link at 236 to 251 ms, down to 124 to 142 ms. The binary grows from 101 to 104 MB.
- Make m7.md's `desk build-self` use the same flags.
- Add `install.sh` to the release upload.
- The attestation condition is owner list O23.

**Tests:** build.test asserts the flags. By hand, build the current target, run it with `--version`, and time start-up. Log both in the commit body.

### EJ: X and the docs that drifted (2 docs commits)
**Files:** `README.md`, new `SECURITY.md`, new `CONTRIBUTING.md`, new `THIRD_PARTY_NOTICES`, `docs/uat/golden-path.md`, `docs/spec/m3.md`, `docs/spec/m1.md`, `CLAUDE.md`.

**Commit 1: X, written from what is built (U, V, W, Z, AA, S, Y, AB).**
- **README:**
  - what desk is; install (while the repo is private: `gh release download` plus `DESK_DOWNLOAD_BASE`, after checking that install.sh honours it); the first run; connecting a model;
  - the safety model in plain words;
  - what isn't done: Linux sandbox unverified in CI, macOS binaries unsigned;
  - `git config --global safe.bareRepository explicit`;
  - "don't export secrets in the shell that starts desk".
- **SECURITY.md:**
  - reporting channel: GitHub private vulnerability reporting (**taken while away**, owner list O24);
  - scope; the threat model in five lines;
  - what the default sandbox still allows: #18, #20, and #19 corrected by the procargs finding.
- **CONTRIBUTING.md:** `bun install`, `git config core.hooksPath .githooks`, `bun run dev`, `bun test`, DCO, the 150-line rule, the principles.
- **THIRD_PARTY_NOTICES:** Bun's licence text exactly as Bun ships it at the v1.4.5 tag, including its JavaScriptCore (LGPL) notice. Don't paraphrase it.

**Commit 2: golden paths and drift.**
- **Golden paths G160 to G168:** connect with a bad key, then a good key; Check again after `ant auth login`; `desk link` in a second browser; doctor green beside a running desk; `--port` and `--workspace`; a dev-mode web edit keeps panes; a server edit during `sleep 20` drains and resumes; a syntax error shows the failure page and recovers on the next save.
- **G1 and "How a run works":**
  - G1's second visit now gets a 403, "Setup code is invalid, expired or already used".
  - Step 1 says a fresh tab opens `#connect`, where you click "Try the fake model".
- **m3.md, Q and its notes:** operator notes are user text after the next user message; say why, and that the model table comes with Y.
- **m1.md:** note that the dev home is now `~/.desk-dev`.
- **CLAUDE.md:**
  - invariant 6's three exceptions: the static `/`, dev `/_bun/`, and `link.sock`;
  - the current spec is release-v0.1.md;
  - the commands list gains `bun install`, `desk doctor`, `bun run build` and the hooks set-up.

## Wave 2 (after wave 1 merges)

### EK: streaming costs the same in a long thread (4 commits)
**Files:** `src/web/packages/chat-view/chat.tsx`, `src/web/slots.tsx`, `src/web/packages/chat.tsx`, `src/web/packages/tools.tsx`, new `test/web/perf.test.tsx`, `test/web/timeline.test.tsx`.

**Problem (verified):**
- Chat calls `useLive`, so every token re-renders every message row through a fresh props object.
- Chat also calls `useThreads`, so any thread's event re-renders every pane.
- Renderers scan the whole thread: `isWaiting` and `ExecutionEnded` in chat.tsx, and `indexOf`, `find` and `some` in tools.tsx.
- The audits measured 88 to 231 ms per token at 1,000 to 3,000 events.

**Commit 1: the live reply on its own.**
- A `LiveReply` component alone calls `useLive`. It calls an `onGrow` callback from Chat, which keeps the stick-to-bottom behaviour.
- Chat reads `useRunning` (EB).
- Rows are a `memo` component.

**Commit 2: the standing performance test** that PLAN 4.7 promises.
- Render Chat with 1,000 message pairs, then apply 100 `live.text` frames.
- Assert that no message row re-renders (a counting renderer).
- Assert the median time per frame stays under 8 ms on this Mac, with a hard ceiling of 30 ms.

**Commit 3: lookup maps.**
- `displayOrder`'s memo also builds a `TimelineIndex`: `endedByCall`, `endedByExecution`, `startedOpen`.
- It's passed as an optional `index` prop on `MessageRendererProps`. This is an additive slot contract change; report it.
- chat.tsx and tools.tsx use it when present and scan as before when it's absent.

**Commit 4: a thinking line.** While the thread is running with no live text and no open tool step, show "Thinking… 12s", counted from the open `execution.started`'s time.

**Tests:**
- The perf test.
- Timeline output is identical with and without `index`.
- The thinking line appears after Send and goes at the first text delta.

### EL: threads you can rename, archive and tell apart (5 commits)
**Files:**
- server: new `src/http/threads.ts`, `src/http/routes.ts` (one spread line), `src/types.ts`, `src/store/events.ts`;
- web: `src/web/store.ts`, `src/web/packages/threads/`, `src/web/packages/panes/shell.tsx` (tab label), `src/web/styles.css` (the narrow rule only);
- tests: new `test/http/threads.test.ts`, `test/store/events.test.ts`, `test/web/store.test.ts`, new `test/web/threads.test.tsx`.

**Problem (verified):** `thread.renamed` is projected, but no route appends it (issue #14). There is no archive event. The sidebar compares titles with the literal `"New thread"` (app.tsx:205), and panes tabs show the raw title.

**Commit 1: rename.**
- Route: `POST /api/threads/:id/rename {title: 1..200}` appends `thread.renamed`, through the same append-and-publish steps routes.ts uses. Copy those three lines; don't import routes.ts internals.
- UI: inline rename in the sidebar (double-click or the row menu). Enter saves, Esc cancels.

**Commit 2: archive on the server.**
- **Event:** `thread.archived {archived: boolean}`.
- **Projection:** a migration with the next free `core-00N` id (AB takes core-004) adds `archived INTEGER NOT NULL DEFAULT 0` to `threads`, which `project()` maintains. `ThreadSummary.archived` is new; both are additive.
- **Route:** `POST /api/threads/:id/archive {archived}`. It answers 409 while the thread is running, so nothing hidden is working.
- **AB interplay:** chats.md releases claims when a chat is archived. If AB exposes a release function, call it. If not, write "AB: archive should release claims and withdraw pending messages" in the commit body.

**Commit 3: archive in the UI.** Archive in the row menu. A collapsed "Archived (N)" section at the bottom with Restore. An open tab of an archived thread stays open.

**Commit 4: one label, one click.**
- `useThreadLabel(store, id)` lives in web/store.ts, the read-only hook API, and both the sidebar and the panes tabs use it. `DEFAULT_TITLE` is exported once (ER later reads it from settings).
- "New thread" starts at once in the last-used workspace, kept in localStorage `desk.lastWorkspace`, else the server default. A small "in <folder> · change" opens today's form.
- The sidebar footer gains a Settings link (`#settings`).

**Commit 5: narrow screens.**
- Below 640 px the sidebar becomes a drawer opened by a "Threads" button, showing the full vertical list. Today it's a 71 px strip.
- The nav gets `aria-label="Threads"`, and the running dot gets visually hidden text, "replying".

**Tests:**
- Rename appends one event and updates the tab and the sidebar.
- Archive is refused while running. An archived thread leaves the list and comes back on Restore.
- The rebuilt projection matches (EP extends this test).
- Two untitled tabs show their first messages.
- One click starts a thread in the remembered folder.
- At 400 px the drawer lists every thread.

### EM: a Settings page (2 commits)
**Files:** new `src/web/packages/settings/`, `src/web/packages/index.ts`, new `test/web/settings.test.tsx`.

**Commit 1: the page.** A `settings` package contributes the `#settings` page. It renders each `settings.section` contribution `{id, title, render}` in order. AC's peer-mode setting and editing's CJ "Code intelligence" both slot in here.

**Commit 2: two sections.**
- **Packages:** every built-in package id, on or off, plus `failedPackages` with their errors (from EE).
- **Connection:** the model, provider and key source from `/api/status`, with a link to `#connect`.

**Tests:** a contributed section renders. A throwing section is contained. A failed package shows its error.

### EN: the composer keeps your words and says what went wrong (2 commits)
**Files:** `src/web/packages/chat-view/composer.tsx`, `src/web/delivery.ts`, `src/web/api.ts`, `src/web/packages/connect.tsx`, new `test/web/composer.test.tsx`, `test/web/connect.test.tsx`. Composer's props stay as they are, because EK owns chat.tsx.

**Commit 1: drafts and buttons.**
- **Drafts:** each thread's draft is kept in sessionStorage (`desk.draft.<thread>`): written on change, read on mount, cleared after a successful send. That survives dev restarts, reloads and moving a tab (AA's and Z's as-built notes).
- **Buttons:** a Send button, which steers while a reply runs, beside Queue and Stop. Today there is no way to send by tapping.
- **Touch:** on `(pointer: coarse)`, Enter inserts a newline.
- **Label:** the textarea gets `aria-label="Message"`.

**Commit 2: error text.**
- `postJson` throws a readable message: the `{error}` text or the plain body, without the status code or the "Error:" prefix.
- A failed fetch becomes "Can't reach desk. Is it running?"
- connect.tsx uses the same reader.

**Tests:**
- A draft survives an unmount and remount, and is cleared on send.
- The Send button posts. Coarse-pointer Enter makes a newline.
- A 400 with `{error}` shows only its text. A network failure shows the plain sentence.

### EQ: a dev drain waits for a rewind (1 commit, `src/loop/reply.ts` `drain()` only)
**Spec:** `drain()` also awaits every hold's release, within the same deadline. A server edit during a rewind must not exit desk mid-restore, which would leave no `checkpoint.restored` (m3.md open item). If CL is open on reply.ts at the time, hand this to CL's builder instead.

**Test:** with a hold taken, `drain()` resolves only after release, or after the deadline.

## Wave 3 (after wave 2 merges)

### ER: one settings file the owner can edit and undo (3 commits)
**Files:**
- server: new `src/settings/file.ts`, new `src/http/settings.ts`, `src/http/routes.ts` (spread line, and `postThread` reads effective values);
- web: `src/web/main.tsx`, `src/web/packages/settings/index.tsx` (registers the section), new `src/web/packages/settings/defaults.tsx`, `src/web/packages/threads/` (default title and workspace);
- tests: new `test/settings/file.test.ts`, new `test/http/settings.test.ts`, `test/web/settings.test.tsx`.

**Problem (verified):** the default model, effort, system prompt, title and workspace are literals in `src/config.ts:45-50`. The only config files are permissions.json and credentials.json. No tool can be turned off.

**Spec:**
1. **The file.** `~/.desk/settings.json`; every field is optional, and no file means today's behaviour:
   - `{defaults?: {model, effort, system, workspace, title}, disabledTools?: string[], disabledPackages?: string[]}`.
   - **Reading:** zod at the boundary; unknown keys are kept on write.
   - **A broken file** gives the defaults plus a `problem` string. It never throws.
   - **The path** comes from `config.home`, imported read-only. config.ts isn't edited; moving the defaults out of it is owner list O4.
2. **Versions.** `writeSettings` first copies the current file to `~/.desk/history/settings/<ISO stamp>.json` (it keeps the last 50), then writes a temp file and renames it, mode 0600. `~/.desk` is hidden from sandboxed commands, so only the owner, through the browser, writes it. AB's PUT for the peers setting is the precedent.
3. **Routes:**
   - `GET /api/settings` gives `{effective, file, problem, versions}`;
   - `PUT /api/settings {settings}`;
   - `POST /api/settings/restore {stamp}`.
4. **New threads:** `postThread` uses the effective defaults and pins `builtinTools` minus `disabledTools`. Unknown names are ignored. Existing threads keep their pinned tools (invariant 2), and reply.ts already runs only pinned tools (reply.ts:279).
5. **UI.**
   - main.tsx fetches `/api/settings` before the first render and `unregister`s each disabled package id.
   - A "Defaults" section edits every field, with switches for tools and packages, Save, and a list of versions with Restore.
   - The threads package uses the effective default title and workspace instead of literals.

**Tests:**
- No file gives today's thread.created.
- A file's system prompt and model are pinned on new threads only.
- A disabled tool isn't pinned.
- A broken file reports its problem and desk still serves.
- Save writes a version first, and Restore brings it back.
- A disabled UI package isn't registered.
- The key from credentials.json never appears in any settings response.

### ES: commands and keys (3 commits)
**Files:** new `src/web/keys.ts`, `src/web/app.tsx` (mounts the listener), new `src/web/packages/palette/`, `src/web/packages/panes/keys.ts`, `src/web/packages/panes/shell.tsx`, `src/web/packages/index.ts`, and their tests.

**Commit 1: the core listener.**
- `command` contributions are `{id, title, run(ctx)}`. `keybinding` contributions are `{keys: "Mod+K", command, inInputs?}`.
- One keydown listener matches on `KeyboardEvent.code`, with Mod as Cmd on macOS and Ctrl elsewhere. It skips text fields unless `inInputs` is set.
- `ctx` carries `{store, thread}`, where thread is the URL's (main pane's) thread.

**Commit 2: the palette package.**
- Mod+K opens a filterable list of every command.
- Built-in commands: New thread, Settings, Rename thread, Archive thread, Stop reply.
- Esc is bound to Stop with `inInputs: true`, but only while that thread is running and the palette is closed.

**Commit 3: panes on the same slots.**
- Panes' shortcuts become keybinding contributions.
- Browser-safe alternatives for the keys Chrome takes: Alt+W closes a tab, Alt+1..9 focus a pane, Alt+[ and Alt+] cycle tabs.

**Tests:**
- A contributed binding runs its command, and not while typing unless `inInputs`.
- The palette filters and runs.
- Esc stops a running reply.
- The panes keyboard tests pass through the new path.

### ET: you can see when desk is unreachable (1 commit)
**Files:** `src/web/socket.ts`, `src/web/store.ts`, `src/web/packages/connect.tsx`, and their tests.

**Problem (verified):** socket.ts reconnects silently, and only dev frames set a banner.

**Spec:**
- The store gains `connection: "connecting" | "live" | "lost"`, set by socket.ts: `connecting` on open until `synced`, `live` at `synced`, `lost` on close.
- The connect package's `status` item shows "Reconnecting to desk…" after 1 s lost, unless a dev restart banner is already showing.

**Tests:** close, then the banner after 1 s; reconnect and sync, then the banner goes; a dev restart shows only the restart banner.

### EO: diff displays stored small and right (1 commit)
**Files:** `src/tools/write-file.ts`, `src/tools/registry.ts`, `src/types.ts` (an optional `line` on the diff display, additive), `src/web/packages/tools.tsx` (DiffView), and tests.

**Problem:**
- Every edit stores the whole file before and after, up to 200 KB (write-file.ts:23-27).
- registry.ts cuts `before` and `after` in the middle separately, so a diff over 30 KB shows wrong lines.
- run_command also stores stdout and stderr twice.

**Spec:**
- The server trims the common leading and trailing lines, keeps 3 lines of context, and records the first line's number in `line`. DiffView uses it when present, so old events render as before.
- The command display stops repeating output that the UI can read from `output`.

**Coordinate:** if editing.md's CB or CC is open on these files, build this after them.

**Tests:** an edit in the middle of a 100 KB file stores under 2 KB and shows the right line number; an old event renders unchanged.

### EP: projections rebuild from the log (1 commit, `src/store/events.ts`, new `test/store/rebuild.test.ts`)
**Spec:** `rebuildProjections(db)` runs in one transaction. It empties every projection table (`threads`, `client_ids`, and any AB added, listed at build time) and refolds the log in cursor order through the same `project()` code. This is invariant 1; m1 promised the test, and it doesn't exist.

**Test:** a mixed workload: threads, renames, archives, messages, redactions and AB events. The tables after a rebuild equal the live ones.

### EZ: disconnect a saved key (1 commit)
**Files:** `src/http/credentials.ts`, `src/llm/connection.ts`, `src/web/packages/settings/connection.tsx`, and tests.

**Spec:**
- `DELETE /api/credentials` deletes credentials.json and re-runs the credential order: environment, then the `ant` profile, then fake.
- Settings → Connection shows "Disconnect saved key" when `keySource` is `file`.
- Undo is pasting the key again. No copy of the key is kept anywhere.

**Tests:** after the DELETE, the file is gone and `keySource` isn't `file`; no response ever contains the key.

## Wave 4 (after wave 3 merges)

### EU: search across threads, as a package (2 commits)
**Files:** new `src/search/index.ts`, new `src/http/search.ts`, `src/http/routes.ts` (spread line), `src/web/packages/threads/` (search box), and tests.

**Spec:**
1. **No core change.** The search package creates its own FTS5 table with `CREATE VIRTUAL TABLE IF NOT EXISTS`, a projection keyed by event id that may vanish, plus a `search_cursor` row.
   - **At start** (when `createRoutes` builds its routes), it catches up from its cursor through `eventsAfter`.
   - **Then** it indexes from the bus: user text, assistant text blocks, and titles.
   - **On `event.redacted`,** it re-indexes the target as blank.
   - **Why not the write path:** `appendEvent` and the migration list stay untouched, so this is a package, not a core change.
2. **Route:** `GET /api/search?q=` quotes each term, so the query can't use FTS syntax, and returns up to 50 `{thread, eventId, snippet}`.
3. **UI:** a search box at the top of the sidebar, also bound to Mod+Shift+F. A hit opens its thread scrolled to the event.
4. **Before building:** check that Bun's Linux SQLite has FTS5. If it doesn't, the package turns itself off and says so in Settings → Loaded packages.

**Tests:**
- A message is found by a word in it.
- A redacted secret is no longer found.
- Catch-up after a restart indexes what was missed.
- `q` with quotes and `*` can't break the query.

**As built (EU):**
- The index lives in its own file, `desk.db-search`, attached as `search`, so the pre-migration backup never copies it. Deleting the file rebuilds the index.
- Hits come newest first, not by relevance: bm25 ranking read every match and froze desk on a common word. Queries use at most 10 distinct words.
- A new thread's title isn't indexed (it is nearly always "New thread"); renames are.
- **Open deviation:** a hit opens its thread but does not scroll to the event. That needs a per-message anchor in chat-view, outside EU's files, so it waits for the orchestrator's approval.

### EV: readable colours, a theme slot, and package CSS in packages (3 commits)
**Files:** `src/web/styles.css`, new CSS files for the connect, panes and timeline packages (each imported from its module: `connect.tsx`, `panes/shell.tsx`, `tools.tsx`), `src/web/app.tsx` (the theme applier), new `src/web/packages/settings/appearance.tsx` plus its registration, and tests.

**Commit 1: contrast and focus.**
- A base rule `a {color: var(--accent)}`. The banner's link measured a contrast of 1.35:1 in dark mode.
- A `:focus-visible` ring token.
- `aria-expanded` on the tool fold button.

**Commit 2: package CSS moves out of styles.css,** unchanged, into each package's own file. Renaming classes to the `.pkg-<id>` prefix is later.

**Commit 3: themes.**
- A `theme` contribution is `{id, title, tokens: {light, dark}}`.
- The core applier sets the chosen theme's CSS variables on `:root`. The choice is kept in localStorage `desk.theme`; the default is System, using the tokens already in styles.css.
- Settings gets an "Appearance" section: Light, Dark, System, plus any contributed themes.

**Tests:** the link colour comes from a token; turning a package off removes its CSS module from the bundle graph; picking a theme sets its variables.

### EW: chat polish (2 commits)
**Files:** `src/web/packages/chat-view/chat.tsx`, `src/web/packages/chat.tsx`, and tests.

**Commit 1: the chat view.**
- A floating "New messages ↓" button when you're scrolled up and content arrives below.
- The time on hover, from `event.at`.
- An empty thread names its workspace folder and gives two example prompts.
- `.messages` gets `role="log"` and `aria-live="polite"`, and only finished replies are announced.

**Commit 2: show thinking.** A per-reply "Show thinking" toggle, off by default, that renders thinking blocks as plain text.

**Tests:** the button appears only when scrolled up; the toggle shows thinking as text, never HTML.

### EY: UAT, notes and issues (docs and runs; no code)
1. **Build the binary from the merged main.** Run it on a fresh DESK_HOME in Chrome with the real model if credentials work (otherwise the fake model, and say so).
2. **Run the flows:** G1 to G32, G51 to G54, G160 onward, and the flows the editing and quality builders added. Include G10 and G11 with a resized window and both themes.
3. **Record:** log every run in `docs/uat/runs.md`, and add an "as built" note per package to this file and to the spec it touches.
4. **Housekeeping on the private repo** (reversible):
   - comment the corrected facts on #19;
   - close #12, #14, #17 and #27 with their commits;
   - close #15 and #26 only if G10, G11 and G29 to G32 pass.
5. **Run `show-docs`.**

## File ownership by wave

| Wave | Package | Owns (edits) |
|---|---|---|
| 1 | EA | http/live.ts |
| 1 | EB | web/store.ts |
| 1 | EC | web/markdown.tsx (+css), packages/chat.tsx, packages/tools.tsx |
| 1 | ED | test/sandbox/*, test/tools/run-command.test.ts |
| 1 | EE | web/app.tsx, web/slots.tsx, packages/index.ts, panes/shell.tsx, packages/connect.tsx, web/api.ts, packages/threads/*, packages/chat-view/* |
| 1 | EF | cli/doctor.ts |
| 1 | EG | web/index.html, web/main.tsx, web/framed.ts, http/routes.ts, http/credentials.ts |
| 1 | EH | store/db.ts, store/redact.ts |
| 1 | EI | scripts/build.ts, release.yml, docs/spec/m7.md |
| 1 | EJ | README, SECURITY, CONTRIBUTING, THIRD_PARTY_NOTICES, golden-path.md, m1.md, m3.md, CLAUDE.md |
| 2 | EK | chat-view/chat.tsx, web/slots.tsx, packages/chat.tsx, packages/tools.tsx |
| 2 | EL | http/threads.ts, http/routes.ts, types.ts, store/events.ts, web/store.ts, packages/threads/*, panes/shell.tsx, styles.css |
| 2 | EM | packages/settings/*, packages/index.ts |
| 2 | EN | chat-view/composer.tsx, web/delivery.ts, web/api.ts, packages/connect.tsx |
| 2 | EQ | loop/reply.ts |
| 3 | ER | settings/*, http/settings.ts, http/routes.ts, web/main.tsx, settings/index.tsx + defaults.tsx, packages/threads/* |
| 3 | ES | web/keys.ts, web/app.tsx, packages/palette/*, panes/keys.ts, panes/shell.tsx, packages/index.ts |
| 3 | ET | web/socket.ts, web/store.ts, packages/connect.tsx |
| 3 | EO | tools/write-file.ts, tools/registry.ts, types.ts, packages/tools.tsx |
| 3 | EP | store/events.ts |
| 3 | EZ | http/credentials.ts, llm/connection.ts, settings/connection.tsx |
| 4 | EU | search/*, http/search.ts, http/routes.ts, packages/threads/* |
| 4 | EV | styles.css, package CSS files, connect.tsx, panes/shell.tsx, packages/tools.tsx, web/app.tsx, settings/appearance.tsx + settings registration |
| 4 | EW | chat-view/chat.tsx, packages/chat.tsx |
| 4 | EY | docs/uat/*, docs/spec/tonight.md and as-built notes |

## Needs the owner

Each item touches a guard rail, adds a dependency, faces outward, or changes a core primitive. A recommendation follows each one. The first three are the most important.

| # | Item | Why it waits | Recommendation |
|---|---|---|---|
| O1 | **Exported secrets reach sandboxed commands.** dev.ts:31-33 copies the whole launching environment into desk, minus two names. Sandboxed commands read it through KERN_PROCARGS2 (audit: STRIPE_SECRET, NPM_TOKEN, X_* tokens). | dev.ts, serve.ts | **Approve:** launch desk from dev.ts with an allow-list (PATH, HOME, USER, SHELL, LANG, LC_*, TERM, TMPDIR, DESK_*), and print EF's names-only warning at start-up. **Do now, by hand:** unset those exports in your shell profile; desk can't fix that. |
| O2 | **The sandbox can read all of `$TMPDIR`, `/private/tmp`, other threads' temp folders and `/Volumes`** (seatbelt.ts:75 allows reading everything outside home). The audit listed 20,105 temp entries and 112 Claude Code output files. | src/sandbox | **Approve:** one deny rule for those roots, placed before the "reachable" allow, so the workspace and the thread's own temp folder win (last match wins). For bwrap, a tmpfs over /tmp and /var/tmp, with the thread's folder bound back in. Tests as in the audit. Closes #18. |
| O3 | **Two desks on one DESK_HOME.** serve.ts runs `replies.resume()` (which cuts the first desk's running replies) before it learns the port is taken. On another port, both serve, and the second takes `link.sock`. | serve.ts | **Approve:** before migrations, probe `link.sock` (as doctor does). If a desk answers, print "desk is already running with its data in X; run `desk link`" and exit 1. Bind the port before `resume()`. |
| O4 | Move the defaults out of config.ts into `src/settings`; let the model propose settings. | config.ts, serve.ts | ER works without it. Approve the move after ER. A model-proposed change should be an approval card, never a direct write, once S's cards exist. |
| O5 | Tools declare what they touch (`resources(input)`) and their default effect; rules.ts derives its built-in rows from the registered tools. | src/permissions | Approve for built-ins. A third-party tool declaring "allow" for itself needs the owner's consent (M8). |
| O6 | A server package list (tools, routes, event types, migrations); serve.ts loops over it. | serve.ts, main.ts | Approve after AB merges. EL, ER and EU already put their routes in their own files, so the list then holds them. |
| O7 | Prompt sections and a note table: event types register `noteText`, passed into `buildRequest`. | request builder (core) | Approve the design. m5a's single placement function wants the same thing. |
| O8 | Tell the model the date, platform and workspace: the date stored in each `msg.user`, the workspace and platform pinned in the system text at creation. | request builder (core) | Approve. Storing the date in the event keeps requests deterministic (PLAN 4.4 rule 3). |
| O9 | **Session cookie sent to every 127.0.0.1 port**, so any local dev server receives the token (RFC 6265 §8.5). | guard.ts, link.ts | **Done** (SH, approved and merged). `/setup` redirects to `#s=<token>`, which goes into localStorage and is sent as `X-Desk-Session`; a live socket carries it as the upgrade URL's `s` parameter, not in `hello` (signin.md, "As built"). |
| O10 | Sessions never expire; no sign-out or revoke (#11). | guard.ts, link.ts | **Done** (SA, approved and merged): 30-day lifetime, `POST /api/sign-out`, `desk link --revoke-all`, and sockets closed with 4401 on revoke. Settings → "Browsers signed in" lists and ends them (signin.md, "As built"). |
| O11 | Enforcement files missing from GUARD_RAILS: tools/paths.ts, run-command.ts, search.ts, checkpoints/git.ts, http/routes.ts, live.ts, credentials.ts, loop/asks.ts. | src/sandbox | Approve before M7 relies on the list. Note it would make EG, EL, ER and EU owner-gated, so add it after tonight's waves. |
| O12 | chmod DESK_HOME to 0700 at start-up when others can read it. | serve.ts | Approve. |
| O13 | Plain start-up errors (no stack traces; "port in use" only on EADDRINUSE); check the workspace at start; serve before the model check; headers on `/api/status`; the static `/` checks Host. | serve.ts | Approve as one commit. |
| O14 | dev.ts timings injectable, so dev-loop.test drops from 26 s to about 3 s. | dev.ts | Approve. |
| O15 | Rewrite the pre-commit hook in TypeScript, adding the 500-line check. | .githooks | Approve. |
| O16 | Revoke an "Always" answer (`perm.rule_revoked`); `deny_always`; deny an ask nobody answers; the untrusted-content flag. | src/permissions | Approve revoke and `deny_always` (they only narrow). Unattended: cancel an ask after 30 min with no socket subscribed. Untrusted content: write the spec first. |
| O17 | Checkpoints under `DESK_HOME/checkpoints` instead of the shared `~/.desk-checkpoints`. | data location | Approve, with old commits still read from the old store. |
| O18 | Per-thread live subscription with paged history (reverses Z's as-built decision; changes `hello`). | types.ts contract | Decide after EA and EB are measured on your real log. |
| O19 | Large values stored as blobs by hash (PLAN day-one item). | data model | Defer to M9, and amend PLAN. |
| O20 | Trash and purge, beyond archive. | append-only invariant | Archive only for v0.1. |
| O21 | Syntax highlighting in code blocks. | dependency | Defer. |
| O22 | CI on push and PRs (ubuntu with bubblewrap and `DESK_REQUIRE_SANDBOX=1` from ED). | Actions minutes | Approve Linux only. AppArmor may need a sysctl step on Ubuntu 24.04. |
| O23 | Release while private: attest only when public, and publish unattested binaries? | outward | Keep holding until you decide on making the repo public. |
| O24 | Vulnerability reporting channel. | outward | GitHub private vulnerability reporting; EJ writes that, reversible. |
| O25 | Bun embeds JavaScriptCore (LGPL) in the binaries. | licence | EJ copies Bun's notice verbatim; check whether more is owed before the first public release. |
| O26 | Refusal fallbacks (#6) and thinking summaries (`thinking.display`). | model adapter (core) | Defer both past v0.1; EK's thinking line covers the blank wait. |

## Dropped because other work covers it

| Gap | Covered by |
|---|---|
| Approval card, rewind, redact UI, badges | S |
| Model and effort pickers, operator-note model table | Y |
| Redaction of package event types (`redactFields`) | AB |
| Start-up `resume()` scanning the log | AB's `events_type` index (core-004) |
| Peers, claims, the peers setting | AB, AC |
| `ps` scans per command, walk realpaths, protected paths per call | editing.md CF |
| Checkpoint cost (5 git spawns) | editing.md CK |
| Whole-thread reads per step and per tool call; POST `/messages` blocking | editing.md CL |
| Notices for native code | editing.md CP |
| Quality checks and house rules in workspaces | quality.md |
| A second provider | providers.md |

Dropped as too small or later: raw SQL outside `src/store/` (reply.ts resume, node/identity.ts), adding `scripts/` to tsconfig (docs-page.ts has uncommitted edits), and layout state in `~/.desk`.

## Verified

**Confirmed by reading the same main:**
- **live.ts:** `send` ignores the return value, and the replay is synchronous. serve.ts sets no backpressure options. Bun 1.4.5's types have `getBufferedAmount`, `drain`, `backpressureLimit` and `closeOnBackpressureLimit`.
- **web/store.ts:** copies the Map and the array per event (lines 54-55) and notifies per frame.
- **app.tsx:** Chat calls `useLive` and `useThreads`, and maps rows through a fresh props object. markdown.tsx:8 lexes on every render.
- **app.tsx, other:** the literal `"New thread"` (:205); Composer text kept in `useState`; postJson throwing `status: body`.
- **Server wiring:**
  - packages/index.ts:11 registers without a try/catch;
  - slotDefs has five slots;
  - routes.ts has no rename or archive route;
  - postThread pins all `builtinTools`, and reply.ts:279 runs only pinned tools;
  - config.ts:45-50 holds the defaults.
- **dev.ts:** copies the whole launching environment, except the two Anthropic names.
- **serve.ts:** `connect()` and `resume()` run before `Bun.serve`, and the link socket is served afterwards.
- **Sandbox:** seatbelt.ts allows reading everything outside home; GUARD_RAILS is as listed; openDb sets no `secure_delete`.
- **Tests and doctor:**
  - the four fixed temp names;
  - doctor's `MODEL_FIX` names `~/.env`;
  - connect.test stubs `matchMedia` in one test only.
- **Release and checkpoints:** release.yml chains `needs: attest`; git.ts defaults to `~/.desk-checkpoints`.

**Taken from the audits without re-measuring:** every timing, the 16 MB drop reproduction, the procargs read of the dev desk's environment, the temp-folder listing, the WAL finding, and the bytecode start-up times.

## Unified build order (after wave B)

Planned 2026-12-16, owner away. This is the one order for the rest of tonight's packages and for isolation.md (HA to HK), editing.md (CA to CL) and quality.md (DA to DF). It replaces those specs' build-order tables and this file's waves 1 to 4 above; each spec stays the source of its packages' detail. Decisions marked **taken while away, reversible** take the spec's own recommendation.

**Starting point:** main after wave B (S, Y, AB and AC from m3.md, release-v0.1.md and chats.md).
- **Already merged from this file:** EC, ED, EF, EH's `db.ts` half, EI, EJ.
- **Not planned here:** O1, O2 and O3, built on owner-review branches.

**What wave B changed that this order relies on:**
- `src/loop/reply.ts` is 499 lines after AB, so CL's first commit moves a block out before anything grows it.
- AC built the Settings page (`src/web/packages/settings.tsx`) and the `settings.section`, `thread.mark` and `chat.header` slots. So EM loses its commit 1, and EE defines only the core slots still missing. EE moves AC's sidebar marks and chat header unchanged, along with Sidebar and Chat.
- S, Y and AC grew `app.tsx`, `web/store.ts`, `slots.tsx`, `packages/chat.tsx`, `packages/tools.tsx`, `socket.ts` and `styles.css`. AB added `src/peers/` and `src/loop/calls.ts`, and changed `live.ts`, `asks.ts`, `events.ts`, `redact.ts` and `types.ts`.

### Rules on top of "Rules for every package"
- **One guard-rail exception: CF commit 1** (`src/sandbox/processes.ts`, libproc through `bun:ffi`). The orchestrator approved it at the owner's direct request, because the `ps` scan is the main reason chats slow each other down. No other package edits a guard-rail file.
- **File ownership, tests included.** Within a wave, no two packages edit the same file. Only the package a wave's table names may edit a shared test helper (`test/web/dom.ts`, `test/http/server.ts`); any other package defines what it needs in its own test file.
- **Merging.** Cherry-pick in the stated order. Run the full suite (`bun test --timeout 20000`) and typecheck after each package. If a merge turns a later package red, that package's builder fixes it on top.
- **Pulling forward.** A later wave's package may start early only if every file it owns is free in the current wave and everything it needs has merged.
- **No real-model benchmark runs** (CA, DA) while the owner is away, because they spend tokens. Fake-model runs and the model-free benches (HA, and CA's `tools` and `turn`) are fine. **Taken while away, reversible.**
- **No package waits for a baseline.** HA's `--ref` and CA's `--src` run the wave-B commit from a temporary worktree, so before-and-after runs are paired at any time.

### Who owns each fix

| Fix | Owner | Merged into the owner, or dropped |
|---|---|---|
| A tab more than 16 MB behind loses frames; a replay in one turn; a subscription and a stringify per socket | **EA** | HB commit 1 (same file, `live.ts`). Isolation rows 6a, 7, 8 |
| Quadratic browser replay; a render per frame; `useRunning` | **EB** | HF (same file, `web/store.ts`). Isolation C3, C5 |
| Every delta re-renders and re-lexes the pane; renderers scan the thread; long threads render every row | **EK** | HG and HH (they need EK's `LiveReply` and `chat-view/chat.tsx`). Isolation C1, C4 |
| Every event re-renders every pane's tab and chat | **HI** | The label half of EL commit 4 (`useThreadLabel`, `DEFAULT_TITLE`). Isolation C2 |
| Whole-thread reads per step and per POST; the drain ignores a rewind; one frame per delta | **CL** | EQ and HB commit 2 (all in `reply.ts`). Isolation rows 5, 6b |
| `ps -A` after every exit; a realpath per walked file; `list_files` blocking in one turn | **CF** | HD commit 1 (same file, `list_files.ts`). CF commit 3 is split: "`edit_file` reads and hashes once" goes to CD; "`protectedPaths()` once" is a guard-rail edit and goes to the owner (N1). Isolation rows 1, 2a, 2b |
| `Buffer.concat` per output chunk | **HC** | Isolation row 4 |
| 5 git calls per checkpoint; the first snapshot lands on the model's first edit | **CK** | |
| Two harnesses, each with an in-process desk and a stall probe | **HA** | CA's `bench/turn.ts` and `bench/tools.ts` import HA's desk builder and probe instead of their own |
| Benchmark runner, metrics, variants, result files | **CA** | DA adds only its task set, scorers and judge to CA's runner, as quality.md says ("DA, inside CA") |
| Settings page | AC (built) | EM commit 1 dropped |
| Diff displays stored whole and cut wrongly | **EO** | Waits for CC, as EO says |
| Editing's "not in this spec": browser replay, a lighter `hello`, start-up | EB; HJ (not planned); O13 (owner) | |

### Wave 1: a heavy chat stops slowing the others (7 packages, 21 commits)

| Key | What, by commit | Source | Commits | Owns | Decisions |
|---|---|---|---|---|---|
| HA | The isolation bench: in-process desk and probe; runs and tree; paired `--ref` and `--budget`; page bench | isolation HA | 4 | `bench/isolation/*`, new `test/bench/isolation.test.ts` | Adds `--sync normal`, which sets the pragma on the bench's own database only, so the owner can judge HE from numbers without a change in `src/`. **Taken while away, reversible.** |
| HC | `capture()` keeps chunk references and joins once | isolation HC | 1 | `src/tools/run-command.ts`, new `test/tools/capture.test.ts` | |
| CF | 1: the libproc process table (short form), and `killAll([])` returns at once. 2: the walk without a realpath per entry, and `shown()` realpaths once. 3 (HD 1): glob in slices of 2,048 and async `lstat` in batches of 256 | editing CF 1-2, isolation HD 1 | 3 | `src/sandbox/processes.ts` (commit 1 only), `src/tools/list_files.ts`, `src/tools/paths.ts`; new `test/sandbox/processes.test.ts`, `test/tools/list_files.test.ts`, `test/tools/hidden.test.ts` | **Linux: no scan.** bwrap's pid namespace already ends everything, so there is no `/proc` scan (editing.md correction 23). **Commit 2 stays out of `src/sandbox/`:** the real-path prefix check sits beside the walk and is built from `hiddenPaths()`. Every hidden-path test must pass unchanged, and the commit is reviewed as enforcement code. If it can't be done without editing `isHidden`, the commit stops and goes to the owner. **Taken while away, reversible.** |
| EA | 1: paced replay with `drain`, close 1013 on a dropped send, the 16 MB backstop. 2 (HB 1): one bus subscription for every socket, one stringify per frame; a backed-up socket skips `live.text` and gets snapshots at `drain` | tonight EA, isolation HB 1 | 2 | `src/http/live.ts`, `test/http/live.test.ts` | 1 MB high-water mark. One `drain` handler serves both the replay and the catch-up. |
| EB | 1: linear replay, one notification at sync, `useRunning`. 2 (HF): after sync, one notification per animation frame | tonight EB, isolation HF | 2 | `src/web/store.ts`, `test/web/store.test.ts` | |
| CL | 1: a pure move of one self-contained block out of `reply.ts`. 2: parsed events per thread (CL 1). 3: POST `/messages` answers first (CL 2), inside `start`, so `routes.ts` is untouched. 4 (EQ): the drain waits for holds. 5 (HB 2): deltas coalesced every 16 ms on `RunningReply` | editing CL, tonight EQ, isolation HB 2 | 5 | `src/loop/reply.ts`, `src/loop/asks.ts`, the file the moved block goes to (`src/loop/calls.ts` or a new one), new `src/loop/thread-cache.ts`, `test/loop/*`, `test/http/server.ts` | **Where the cache is fed:** where a committed event is published, never inside `appendEvent`, which stays unchanged because it is a core primitive. If publishing isn't synchronous with the commit, stop and report. **Taken while away, reversible.** |
| EE | As specified above: the threads and chat-view packages, core slots, failures contained | tonight EE | 4 | `app.tsx`, `slots.tsx`, `packages/index.ts`, `panes/shell.tsx`, `packages/connect.tsx`, new `web/api.ts`, new `packages/threads/*` and `packages/chat-view/*`; the web tests `app`, `shell`, `panes-shell`, `connect`, `slots`, `status` and `controls`; `test/web/dom.ts` | Defines only the core slots wave B didn't add. Moves AC's `thread.mark` and `chat.header` uses unchanged. |

**Cherry-pick order:** HA, HC, CF, EA, EB, CL, EE. Single-file server fixes go first. CL follows EA, so HB's two halves meet in order. EE goes last because it is the widest refactor.

### Wave 2: panes on their own; correctness (6 packages, 14 commits)

| Key | What, by commit | Source | Commits | Owns | Decisions |
|---|---|---|---|---|---|
| EH | The rest of EH: `wal_checkpoint(TRUNCATE)` after a redaction, and the backup rewritten | tonight EH | 1 | `src/store/redact.ts`, `test/store/redact-files.test.ts` | The backup is never deleted automatically (already taken above). |
| EP | `rebuildProjections`, with its test | tonight EP | 1 | `src/store/events.ts`, new `test/store/rebuild.test.ts` | EL extends the test in wave 4. |
| EG | CSP, nosniff, no-store, refuse to run framed | tonight EG | 1 | `web/index.html`, `web/main.tsx`, new `web/framed.ts`, `http/routes.ts` (`guarded()` only), `http/credentials.ts`, new `test/http/headers.test.ts`, `test/http/server.ts` | If HMR breaks under the CSP, stop and report; never loosen it. |
| CA | The edit benchmark: runner and metrics; fake and real modes, fixtures; `desk-agentic`, `tools` and `turn` | editing CA | 3 | `bench/edit/*`, `bench/tools.ts`, `bench/turn.ts`, new `test/bench/edit.test.ts` | **Fixtures:** copy omp's 40 with both MIT notices (editing question 4). **Baselines:** `--src <folder>` runs them. **Real-model mode:** built and tested on a fake, never run. **Taken while away, reversible.** |
| HI | 1: `useThreadLabel` and one exported `DEFAULT_TITLE`, used by the sidebar. 2: one `TabLabel` per tab, reading `useThreadLabel` and `useRunning`; `LeafView` calls no whole-list hook | isolation HI, tonight EL 4 (label half) | 2 | `web/store.ts`, `panes/shell.tsx`, `packages/threads/*`, `test/web/store.test.ts`, `test/web/panes-shell.test.tsx`, new `test/web/pane-renders.test.tsx` | |
| EK | 1: `LiveReply`, memoised rows, `useRunning`. 2: the standing perf test. 3 (HG): `StreamingMarkdown`. 4: lookup maps (an additive `index` prop; report it). 5 (HH): the newest 200 events, the window frozen while scrolled up. 6: the thinking line | tonight EK, isolation HG, HH | 6 | `chat-view/chat.tsx`, `slots.tsx`, `packages/chat.tsx`, `packages/tools.tsx`, `web/markdown.tsx`; new `test/web/perf.test.tsx`, `test/web/timeline.test.tsx`, `test/web/markdown.test.tsx`, new `test/web/chat-window.test.tsx`, `test/web/dom.ts` | |

**Cherry-pick order:** EH, EP, EG, CA, HI, EK.

**After wave 2 (the orchestrator, no package):**
- Run HA's full bench, `--ref <wave-B commit> --budget`, plus the page bench, and once more with `--sync normal` for the owner's HE decision. Commit the results to `bench/results/` with a short note.
- A row that misses names its cause from the profile. If walk x6 misses with `rg`'s JSON parsing on top, moving that parse off the main thread becomes the next package (isolation.md, "Not in this spec").

### Wave 3: the budget enforced; editing (5 packages, 12 commits)

| Key | What, by commit | Source | Commits | Owns | Decisions |
|---|---|---|---|---|---|
| HK | The budget as tests (server and browser) | isolation HK | 1 | new `test/perf/isolation.test.ts`, new `test/web/isolation.test.tsx` | Merges first and must pass on the merged main. If it fails, report the metric; never loosen a ceiling. |
| CK | 1: 5 git calls become 3, no empty commit, `gc.auto=0`. 2: the first snapshot runs in the background at thread creation, and a step waits for it | editing CK | 2 | `src/checkpoints/git.ts`, `src/http/routes.ts` (one call in `postThread` and the `Checkpoints` type), `test/checkpoints/git.test.ts`, `test/loop/checkpoints.test.ts`, `test/http/server.ts` | |
| CE | Lean search: shape, then options | editing CE | 2 | `src/tools/search.ts`, `test/tools/search.test.ts` | |
| CB·CD | One builder, because both edit `read_file.ts` and `edit-file.ts`. CB 1: line endings, prefixes, small cases. CB 2: misses and duplicates. CD 1: `read_file` shaping. CD 2: `seen` keeps text, and `edit_file` reads and hashes once (from CF 3) | editing CB, CD, CF 3 (half) | 4 | `src/tools/edit-file.ts`, `read_file.ts`, `write-file.ts`, `src/types.ts` (`Seen`; report it), `src/loop/reply.ts` (the two `seen` map types only), their tests in `test/tools/` | **Stale edits:** keep refusing every one, and show the diff (editing question 7). No fuzzy matching. **Taken while away, reversible.** |
| DA | The quality bench: task format, scorers and clean resolve rate, the judge | quality DA | 3 | `bench/quality/*`, new `test/bench/quality.test.ts` | **Tasks:** an agent drafts the three validation tasks and the 12-task set, marked "draft, for the owner's approval". Reference patches for the bug fixes wait for the owner (quality question 9). **Judge:** a different Claude model from the agent's (question 8). No real-model runs. **Taken while away, reversible.** |

**Cherry-pick order:** HK, CK, CE, CB·CD, DA.

### Wave 4: editing finished; threads, Settings, composer (4 packages, 11 commits)

| Key | What, by commit | Source | Commits | Owns | Decisions |
|---|---|---|---|---|---|
| CC | 1: `edits[]`. 2: results that show the change | editing CC | 2 | `src/tools/edit-file.ts`, `test/tools/edit-file.test.ts` | |
| EM | 1: move `packages/settings.tsx` to `packages/settings/index.tsx` (a pure move), and add the Packages section (ids and `failedPackages`). 2: the Connection section | tonight EM 2 | 2 | new `packages/settings/*`, `packages/index.ts` (the import path), new `test/web/settings.test.tsx`, `test/web/peers-settings.test.tsx` (the import path) | The folder matches the paths ER, EZ and EV expect. **Taken while away, reversible.** |
| EN | 1: drafts survive, Send button. 2: plain error text | tonight EN | 2 | `chat-view/composer.tsx`, `web/delivery.ts`, `web/api.ts`, `packages/connect.tsx`, new `test/web/composer.test.tsx`, `test/web/connect.test.tsx` | |
| EL | 1: rename. 2: archive on the server. 3: archive in the UI. 4: one-click new thread in the last workspace, and the Settings link. 5: the narrow drawer and labels | tonight EL (without commit 4's label half, now in HI) | 5 | new `http/threads.ts`, `http/routes.ts` (one spread line), `src/types.ts`, `src/store/events.ts`, `web/store.ts`, `packages/threads/*`, `styles.css` (the narrow rule only); new `test/http/threads.test.ts`, `test/store/events.test.ts`, `test/store/rebuild.test.ts`, `test/web/store.test.ts`, new `test/web/threads.test.tsx`, `test/web/dom.ts` | Archive answers 409 while running. If AB exposes a claim release, archive calls it; otherwise the commit body says so. |

**Cherry-pick order:** CC, EM, EN, EL.

### Wave 5: configuration and keys; checks library (6 packages, 12 commits)

| Key | What, by commit | Source | Commits | Owns | Decisions |
|---|---|---|---|---|---|
| EO | Diff displays stored trimmed; command output not stored twice | tonight EO | 1 | `src/tools/write-file.ts`, `src/tools/registry.ts`, `src/tools/run-command.ts`, `src/types.ts` (an optional `line`; report it), `packages/tools.tsx`, `test/tools/write-file.test.ts`, `test/tools/registry.test.ts`, `test/web/timeline.test.tsx` | |
| ET | A lost connection is shown | tonight ET | 1 | `web/socket.ts`, `web/store.ts`, `packages/connect.tsx`, `test/web/socket.test.ts`, `test/web/store.test.ts`, `test/web/connect.test.tsx` | |
| EZ | Disconnect a saved key | tonight EZ | 1 | `http/credentials.ts`, `llm/connection.ts`, `packages/settings/connection.tsx`, `test/http/credentials.test.ts`, `test/llm/connection.test.ts`, new `test/web/disconnect.test.tsx` | |
| ES | 1: the core key listener. 2: the palette. 3: panes on the same slots | tonight ES | 3 | new `web/keys.ts`, `app.tsx`, `slots.tsx` (prop types only, if EE left one out), new `packages/palette/*`, `panes/keys.ts`, `panes/shell.tsx`, `packages/index.ts`; new `test/web/keys.test.tsx`, `test/web/panes-keys.test.ts`, `test/web/dom.ts` | |
| ER | `~/.desk/settings.json`: the file, the routes, the UI | tonight ER | 3 | new `src/settings/file.ts`, new `http/settings.ts`, `http/routes.ts`, `web/main.tsx`, `packages/settings/index.tsx`, new `packages/settings/defaults.tsx`, `packages/threads/*`; new `test/settings/file.test.ts`, new `test/http/settings.test.ts`, `test/web/settings.test.tsx`, `test/http/server.ts` | `config.ts` isn't edited; moving the defaults out of it is O4. |
| DB (part 1) | DB 1: the check interface and parsers. DB 2: definitions, detection and config. DF: house rules | quality DB 1-2, DF | 3 | new `src/quality/check.ts`, `checks.ts`, `parsers.ts`, `definitions.ts`, `detect.ts`, `config.ts`, `house-rules.ts`; new `test/quality/*` | DF goes in the same builder because it uses DB 1's types. It lands registered in no list, so desk behaves as before. |

**Cherry-pick order:** EO, ET, EZ, ES, ER, DB.

### Wave 6: polish, search; check runner (4 packages, 9 commits)

| Key | What, by commit | Source | Commits | Owns | Decisions |
|---|---|---|---|---|---|
| EW | 1: the chat view (jump to latest, times, empty thread, live region). 2: show thinking | tonight EW | 2 | `chat-view/chat.tsx`, `packages/chat.tsx`, new `test/web/chat-polish.test.tsx` | |
| EV | 1: contrast and focus. 2: package CSS moves out of `styles.css`. 3: the theme slot and Appearance | tonight EV | 3 | `styles.css`, new CSS files for connect, panes and timeline, `packages/connect.tsx`, `panes/shell.tsx`, `packages/tools.tsx`, `app.tsx`, `slots.tsx` (theme props only, if missing), new `packages/settings/appearance.tsx`, `packages/settings/index.tsx`; new `test/web/theme.test.tsx`, `test/web/dom.ts` | |
| EU | 1: the FTS5 index and route. 2: the search box | tonight EU | 2 | new `src/search/index.ts`, new `http/search.ts`, `http/routes.ts`, `packages/threads/*`; new `test/search/index.test.ts`, new `test/http/search.test.ts`, `test/http/server.ts` | If Bun's Linux SQLite lacks FTS5, the package turns itself off and says so in Settings, under Packages. |
| DB (part 2) | DB 4: `run.ts`. DB 5: `baseline.ts` | quality DB 4-5 | 2 | new `src/quality/run.ts`, `baseline.ts`, `test/quality/*` | **`run.ts` takes its sandbox policy from its caller.** Production has none until the owner approves `checkPolicy` (N6), so every check would report `blocked`, with "waits for the owner's checkPolicy" as the reason. Tests pass `run_command`'s policy. Still registered in no list. **Taken while away, reversible.** |

**Cherry-pick order:** EW, EV, EU, DB.

### Wave 7: UAT and after-runs (EY, docs and runs only)

EY runs as specified above, with these additions:
- **After-runs:** HA's bench, `--ref <wave-B commit> --budget`, plus the page bench; and CA's `tools` and `turn` against the wave-B commit, on the fake model. Results go to `bench/results/`.
- **Golden paths:** add G110 to G114 to `docs/uat/golden-path.md`, and run them with the other flows.
- **As-built notes:** one per package, in this file and in isolation.md, editing.md and quality.md, saying what was merged into what.
- **Last:** run `show-docs`.

### Not planned, and why
- **HE** (`synchronous = NORMAL`): the owner's call. HA's `--sync normal` run gives the numbers for it (isolation question 2).
- **HJ**: needs O18.
- **HD commit 2** (the listing Worker): editing question 12 recommends A (native), and isolation question 4 builds the Worker only with C or D. So it waits for that answer.
- **CM, CN, CO, CP**: native code, waiting for the owner.
- **CG to CJ**: CG commit 1 (the sandbox seam) and CI's permission rows are guard-rail edits (editing questions 3 and 13), and CH, CI and CJ need CG.
- **DC, DD, DE, DG, DH and DK** wait for `checkPolicy`. Every check spawns under it, and it is a guard-rail edit (quality question 3). Built now, DD would add a loop to `reply.ts` that can only report `blocked`, and DE would pin into every new thread a prompt section naming checks desk can't run. DG also needs CH.
- **DI and DJ**: need M5a.

### Needs the owner (added by this order; O4 to O26 above still stand)

| # | Item | Recommendation (from its spec) |
|---|---|---|
| N1 | CF commit 3's other half: `protectedPaths()` computed once at start (`src/sandbox/index.ts`) | Approve; it saves rebuilding the list on every edit and spawn |
| N2 | HE: `synchronous = NORMAL` | Decide from HA's paired run with `--sync normal`; adopt only if it cuts the walk or mix stall or p99 by 20% (isolation question 2) |
| N3 | HJ, per-thread subscription (O18) | Approve the design; build it last, and keep it only if HA shows a gain (isolation question 3) |
| N4 | Native code: CM, CN, CO, CP and the choice of HD commit 2 (editing questions 12 to 14, isolation question 4) | A, all of it, each behind its tests and fallback |
| N5 | The language-server sandbox seam and the `code` and `rename_symbol` permission rows (editing question 3), which unblock CG to CJ | Approve all four |
| N6 | `checkPolicy`, the `check` and `quality_report` permission rows, and `DESK_QUALITY_BUDGET` in `config.ts` (quality question 3); the gate continuing a running execution (question 2); the default level (question 1) | Approve; `balanced`; yes, bounded. This unblocks DC, DD, DE, DH and DK |
| N7 | Real-model benchmark runs (CA, DA): tokens, and DA's task set and reference patches (quality question 9); running omp yourself for the comparison (editing question 9) | Run the baselines on Opus 5.5 and Haiku 5.5 once you approve the drafted tasks |
| N8 | A process per chat, the literal "terminal pane" (isolation question 6) | No: the measured fixes bring a light chat to within 26 ms of idle beside six heavy ones. Revisit only if HA's after-run still shows garbage-collection stalls over 100 ms as the top cost |

## Owner branches ready to approve

**Merged 2026-12-16, approved by the owner,** after a rebase and a check that each fix still holds. O1 keeps the four SDK names below on the allow-list (the dev fix that passes desk the names the SDK uses to find a login profile).

| Branch | Item | What it does |
|---|---|---|
| `owner/o1-env-allowlist` | O1 | dev.ts launches desk with an allow-listed environment, so exported secrets in your shell can't reach sandboxed commands. XDG_CONFIG_HOME, ANTHROPIC_CONFIG_DIR, ANTHROPIC_PROFILE and ANTHROPIC_BASE_URL still pass through. |
| `owner/o2-sandbox-temp` | O2 | The sandbox can't read $TMPDIR, /private/tmp, /tmp, /var/tmp, other threads' temp folders or /Volumes; the workspace and the thread's own temp folder stay readable. Closes #18. |
| `owner/o3-one-desk-per-home` | O3, O12, O13 | A second desk on the same data refuses to start before it can cut the first one's replies; DESK_HOME is made 0700; plainer start-up errors. Two O13 items couldn't be done in Bun 1.4.5 (see the branch's commits). |
| `owner/n9-cookie-per-port` | N9 | The session cookie is named per port, so two desks on one machine stop signing each other out (UAT bug #3). Everyone signs in once more after it. |
| `owner/n10-seatbelt-symlinked-home` | N10 | Pre-existing sandbox bug: if HOME is a symlink, the seatbelt home rule ORs its filters and the whole home becomes readable. Wrapped in `require-all`; a test proves it. Not exploitable on this Mac (HOME isn't a symlink). |
