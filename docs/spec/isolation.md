# Isolation spec: independent chats, each pane performs on its own

The owner, 2026-12-16: "sometimes the performance suffers when i have multiple chats. I want each pane/tab to be sort of independent performance wise as much as we can, so like a heavy workflow doesn't fuck up another chat. sort of like its own terminal pane. obviously we are dependent on the cpu, but we should try to be as conscious of improving our performance."

**Goal:** a heavy chat (commands, big listings, long streams, a long tool-heavy thread) never makes another chat feel slow. A light chat beside six heavy ones answers within 30 ms of how it answers alone, and its pane keeps 60 fps with zero re-renders it didn't ask for. The budget below says exactly what that means, and a test enforces it.

Read first: `docs/principles.md`, `CLAUDE.md`, `docs/spec/release-v0.1.md` (Z panes, AA dev mode, the wave A notes), `docs/spec/ui-packages.md`, `docs/spec/editing.md` (CF, CK, CL), `docs/spec/tonight.md` (EA, EB, EC, EK, EL and O18), `src/http/live.ts`, `src/loop/reply.ts`, `src/web/store.ts`.

**Letters and numbers.** Packages run from **HA** to **HK**, because tonight.md already uses EA to EZ and cloud.md uses FA to GB. Golden paths run from **G110** to **G115** (quality.md ends at G105, cloud.md starts at G130).

**Most of the fix lives in other specs.** The single biggest cause is editing.md's CF. Half of the browser fixes are tonight.md's EB, EC, EK and EL. This spec measures all of it, adds what nobody else covers, and owns the budget. The table in "Where the time goes" names one owner for every fix.

## What the owner feels, and why

- **desk does nearly all its work on one main thread.** Chats share it. A few paths hold it for a long time, and every other chat waits behind them.
- **The worst path:** after any child process exits (each git call a checkpoint makes, each `run_command`, each `rg`), desk runs `ps -A` through `spawnSync`. That freezes the whole server for about 56 ms each time. With 6 chats running commands it holds the main thread 92 to 97% of the time, and a one-line reply in another chat takes **8.6 to 10 s instead of 45 ms**.
- **Second:** big file walks. A realpath per file makes one 50k-file `list_files` about 2.7 s of solid main-thread work.
- **The socket is never the problem.** Frame delay from publish to the tab stayed under 16 ms p99 in every run, before and after (under 8 ms outside walk x6, where 9 cores are busy). The damage is always the main thread being busy before a frame can be published.
- **In the browser,** every streamed piece of text re-renders the whole pane and re-parses the Markdown of every message in it, and every event in any thread re-renders every open pane. With 3 heavy panes the page drops to 6 to 10 fps and the idle pane's typing lags 1.9 to 7.5 s.
- **A correctness bug:** once a tab is more than 16 MB behind, Bun silently drops frames, durable events included. `live.ts` ignores `send()`'s return value. tonight.md's EA fixes it.
- **No Rust and no new dependency are needed.** Every fix uses Bun built-ins: `bun:ffi`, `Worker`, `fs/promises` and a SQLite pragma. Where Rust was measured (the process table), it equalled TypeScript.

## How it was measured

- **Machine:** the owner's Mac (Intel i9-9980HK, 16 threads, macOS 14.4), Bun 1.4.5, Chrome. desk main as of the code-quality spec (server) and as of the docs page listing the cloud spec and tonight's plan (browser), both 2026-12-16; the commits between them change only docs.
- **Server harness:** a desk built in process from desk's own modules, with the real reply loop, tools, seatbelt sandbox, git checkpoints and WAL SQLite. It adds a scripted fake model, a 2 ms event-loop probe and a publish time on every frame. One **light** thread gets a question every ~200 ms, answered in 8 chunks 5 ms apart (about 45 ms when idle). N **heavy** threads loop beside it:
  - `stream`: 2 MB of text in 5,000 deltas;
  - `cmd`: 3 steps of `run_command "yes | head -c 50000000"`;
  - `walk`: 3 steps of `list_files **/*.txt` plus `search needle` over a 50k-file, 500-folder tree;
  - `spawns`: 5 steps of `run_command true`, each with a checkpoint (about 6 git spawns);
  - `mix`: all four.
- **Browser harness:** two real desks with a scripted heavy model (about 1.5 KB of Markdown per step in many deltas, plus `read_file` calls), a page script that sets the pane layout, sends the heavy messages, records frame intervals for 8 s and "types" into the idle pane every 100 to 200 ms.
- **Every fix was prototyped** behind flags in a copy of desk, so before and after ran the same code. Nothing in the repo was changed.
- **Noise:** other agents loaded the machine (load average up to 179). Every headline before/after number comes from paired runs, before and after back to back per scenario at the same load (20 to 75). The review re-ran the after-side at this Mac's usual background load (8 to 17): the rankings held in every pass.
- **One run's p99 is its worst turn.** A 15 s run has about 70 light turns, so its p99 turn and its longest stall are single samples. Walk x6 with the Worker, over 8 runs: p99 turn 151 to 531 ms, longest stall 128 to 510 ms. So the budget below judges those two rows on the median of 3 runs.
- **Not measured:** Linux, the real model, and the per-thread subscription (HJ), which wasn't prototyped.

## Where the time goes, and who fixes it

### Server

| # | Cause | Measured | Fix | Owner |
|---|---|---|---|---|
| 1 | `spawnSync(ps -A)` after every child exit, twice (`processes.ts:23`, from `sandbox/index.ts:197`); about 13 scans per `run_command` step | 56 ms each (73+ loaded). Share of the main thread: cmd x1 67%, cmd x6 92%, spawns x3 97%, mix x6 89%. Light turn 8.6 s (cmd x6), 10 s (spawns x6); heavy threads finished 0 turns | libproc through `bun:ffi`: 1.6 ms for the table, 0.5 to 1 ms for a session-only scan; `killAll([])` returns at once. Share 92% → 6% | **CF commit 1** (editing.md; guard rail, owner applies it) |
| 2a | `isHidden` realpaths every walk entry; `shown()` realpaths the workspace per output line | realpath 72% + `relative` 17% of the walk. 50k files: 2,663 to 3,192 ms of main thread | Lexical hidden check; one realpath per call. Walk 2,663 → 168 ms | **CF commit 2** |
| 2b | `list_files` runs `lstatSync` on every match and the glob on every path in one turn | One 348 to 365 ms block per 50k listing | Async `lstat` in batches of 256 (50k in 65 ms, 0.4 ms lag); glob in slices with a yield between | **HD commit 1** |
| 2c | Concurrent walks fill the main heap: 6 × 50k-path arrays, 300k promises, the sorts and their garbage collection | About 900 ms of GC-like stalls with 6 walks after fixes 2a and 2b | The whole listing in a Worker, with its own heap and collector. Single listing: worst stall 4 ms. walk x6 light turn p50 2,579 → 50 ms (all fixes on) | **HD commit 2**, or CN's native walk if the owner approves it (open question 4) |
| 3 | `synchronous` left at FULL: every commit fsyncs on the main thread (`store/db.ts:8`) | Idle 0.24 ms per append (0.14 with NORMAL). Under walk x6, COMMIT was 17% of main-thread samples and single appends took up to 353 ms | `PRAGMA synchronous = NORMAL` | **HE**, the owner's call (open question 2) |
| 4 | `run_command` copies its 32 KB tail with `Buffer.concat` on every chunk (`run-command.ts:24-25`) | cmd x6: 2,120 ms of main thread per 15 s over 86k chunks | Keep chunk references, drop whole chunks off the front, join once. 2,120 → 36 ms | **HC** |
| 5 | `threadEvents()` reads and parses the whole thread several times per step (`reply.ts:219, 272, 342, 352`, `asks.ts:52`); breaks invariant 5 | 24 to 39 ms per call for a 20 MB, 1,000-event thread; stream x6 spent 266 ms in it | Parsed events per thread, kept current by the single writer. stream x6: 266 → 41 ms | **CL commit 1** (editing.md) |
| 6a | Each socket has its own bus subscription and stringifies every frame (`live.ts:22, 57`) | send + stringify 10 to 12% of the main thread for stream x6 (14 to 17% with 4 tabs) | One subscription, encode once. 4 tabs: stringify 130 → 25 ms | **HB commit 1** |
| 6b | One frame per model delta (`reply.ts:230`) | stream x1: 12,395 frames; 3 streams × 4 tabs: 138k sends, 584 ms in `ws.send` | One frame per 16 ms per reply: 1,432 frames, 13k sends, 110 ms. desk's CPU for 6 streams 28% → 17% | **HB commit 2** |
| 6c | Every tab gets every thread's frames, including each 2 MB `msg.assistant` | A tab showing only the light thread received 47 to 64 MB in 15 s | A tab names the threads it shows; others send only summary events | **HJ**, gated on tonight.md O18 (open question 3). Not prototyped |
| 7 | Bun drops frames once 16 MB are queued; `live.ts` ignores `send()`'s return | 400 × 256 KB frames to a stalled reader: 4 sent, 66 queued, **330 dropped** | `closeOnBackpressureLimit`, close on a dropped send, paced replay | **EA** (tonight.md). HB keeps the backlog under 1 MB in normal use |
| 8 | A new tab's replay (`goLive`) sends the whole log in one turn | 33 to 38 ms for a 36 to 40 MB log, growing with the log | Paced replay with drain | **EA** |

**Left after all of these:** stalls of 100 to 300 ms with 6 heavy threads (up to 510 ms in walk x6's worst run), landing inside trivially cheap calls (a 166 ms `ws.send`, a 33 ms `buildRequest`). They are garbage collection and CPU contention with 4 to 5 cores of child processes, not one code path. Also left: parsing `rg`'s JSON on the main thread (`search.ts:55`), and `hiddenPaths()` reading the home folder on every spawn and walk. Both are named under "Not in this spec".

### Browser

| # | Cause | Measured | Fix | Owner |
|---|---|---|---|---|
| C1 | Every `live.text` delta re-renders the pane's whole history; neither `Slot` nor `Markdown` is memoised, so every reply re-runs `marked.lexer`; the live reply is lexed from its start on every delta (`app.tsx:233-238`, `markdown.tsx:7-9`) | 1 heavy pane at ~90 deltas/s: 42,180 message renders and 17.7 MB lexed in 8 s, 44% of the main thread. 3 panes: 98%, 9 fps, idle-pane input p50 1,855 ms | Rows memoised and only the live reply re-renders; `Markdown` memoised; the live reply lexes only from its last two blocks. 1 pane 4%, 3 panes 7% at 59 fps | **EK commit 1** (rows, `LiveReply`), **EC commit 1** (`Markdown` memo), **HG** (the live reply's tail) |
| C2 | `Chat` calls `useThreads` to read `running`, and `LeafView` calls it for tab titles; `threads` fires on every event in any thread (`app.tsx:212`, `panes/shell.tsx:224, 263`, `store.ts:71`) | The idle pane re-rendered 14 to 106 times per 8 s; beside 6 hidden heavy tabs, 79 times | Each chat and each tab subscribes only to its own thread. Idle pane: 0 re-renders in every scenario | **EB** (`useRunning`), **EL commit 4** (`useThreadLabel`), **HI** (no whole-list hook left in a pane, and the test) |
| C3 | `store.apply` notifies synchronously for every frame, so each delta is its own React render (`store.ts:27-31`, `socket.ts:25-27`) | Batching off, other fixes on: 3 heavy panes 27% against 7%; long-thread workflow 72% against 20%, load 9.3 s against 0.47 s | Notify once per animation frame | **EB** (until `synced`), **HF** (after it) |
| C4 | Each renderer gets `events: shown`, which changes on every event; `Timeline` runs `indexOf` and `find` per step (`tools.tsx:20-35, 43-46`, `chat.tsx:20-27, 49`) | A 760-event thread at ~25 events/s with C1 to C3 fixed: 62,598 renders, 20% | Lookup maps; render only the newest 200 events. 14,143 renders, 9%, input p95 21 ms | **EK commit 3** (maps), **HH** (window) |
| C5 | `applyEvent` copies the thread's array per event, so replay is quadratic | Store alone: 10 × 5k events 617 ms; 2 × 25k 2,632 ms | Append in place until `synced` | **EB** |

Hidden tabs were already cheap (3%): `LeafView` mounts only the active tab's chat. A Markdown Worker or a WASM lexer isn't worth it: after the fixes, lexing took 126 ms per 8 s with six heavy panes (1.6%).

### Asks of other packages

These are already in their specs; this spec relies on them and its tests check them.
- **CF commit 1:** the short-form table (`PROC_PIDT_SHORTBSDINFO`), as CF says. The isolation prototype used the full form, which CF's review showed misses other users' processes.
- **CL commit 1:** the single writer keeps the cache current, as CL says. The isolation prototype caught up by cursor instead, which could cache a rolled-back write.
- **EA:** keeps `closeOnBackpressureLimit` and closes on a dropped send. HB builds on its `send()` and `drain`: one `drain` handler continues a paced replay if one is running, and otherwise sends HB's catch-up snapshots.
- **EB:** `useRunning`. HF changes only what happens after `synced`.
- **EK:** `LiveReply` stays the only `useLive` caller. HG gives it `StreamingMarkdown`.
- **EL:** tabs read `useThreadLabel`. HI makes sure the running dot does too, through `useRunning`.

## The budget

### What is measured

- **Event delay:** how late desk's event loop runs a callback that was due, from a 2 ms timer inside desk. Every frame for the light chat waits at least this long. Reported as p99 and as the longest stall.
- **Light turn:** from the light chat's POST to its `msg.assistant` reaching the tab. This is what the owner feels.
- **Heavy progress:** turns each heavy thread finishes in 15 s. A fix must not buy the light chat's speed by starving the heavy ones.
- **Idle pane renders:** how many times the idle pane's chat re-renders while other panes work.
- **Input latency (Chrome):** from a keystroke being due to the next painted frame after the idle pane rendered it. By this definition, waiting for the next frame alone costs up to 16.7 ms at 60 Hz.
- **Main-thread JS share (Chrome):** time applying frames and rendering, over wall time.

### The numbers

With 6 heavy threads of each kind (cmd, spawns, walk, mix, stream; and stream with 4 tabs), at this Mac's usual background load (load average under 12; other agents keep it near 8). The last two columns are the paired runs at load 20 to 75, with the review's re-runs at load 8 to 17 where they differ. The p99 turn and the longest stall are the median of 3 runs.

| Metric | Budget | Before | All prototypes |
|---|---|---|---|
| Event delay p99 | **≤ 50 ms** | 806 to 1,766 ms (cmd, spawns, walk, mix); 3 to 4 ms (stream) | 1.2 to 19.7 ms |
| Light turn p50 | **≤ idle + 30 ms** | 1.3 to 10 s (cmd, spawns, walk, mix) | 44 to 72 ms (idle 44 to 48) |
| Light turn p99 (median of 3 runs) | **≤ 400 ms**; target 150 ms | up to 10.6 s | 79 to 334 ms; walk x6 151 to 531 ms per run (median about 330) |
| Longest stall (median of 3 runs) | **≤ 350 ms**; target 100 ms | 206 to 1,766 ms | 22 to 302 ms; walk x6 128 to 510 ms per run (median about 270) |
| Heavy progress | **every heavy thread ≥ 1 turn** | 0 (cmd, spawns, walk) | 1 to 16 |
| Frame delay, publish to tab, p99 | **≤ 20 ms** | ≤ 3 ms | ≤ 16 ms (walk x6); ≤ 8 ms elsewhere |
| Idle pane renders (6 heavy panes) | **0** | 14 to 106 per 8 s | 0 |
| Input latency p50 / p95 (6 heavy panes visible) | **≤ 20 / 33 ms** | p50 1,855 to 6,499 ms (3 to 6 panes) | 15 / 23 ms |
| Idle pane fps | **≥ 55** | 6 to 10 | 59 to 60 |
| Main-thread JS (6 heavy panes) | **≤ 20%** | 98 to 107% | 12% |
| Load with a 760-event thread open | **≤ 1 s of JS** | 18.8 s | 0.31 s |

- **Why the p99 turn and the longest stall have a budget and a target.** The prototypes met 150 ms and 100 ms for cmd, spawns and mix (79 to 145 ms; 22 to 94 ms), but not reliably for walk or stream (stream x6: 128 and 334 ms p99 turn, 142 and 302 ms stall, in two runs), where garbage collection and CPU contention remain. The budget is what the measured fixes give; the target is what HD commit 2 and HJ aim for. Each is reported as measured.
- **Walk x6 is the row most likely to miss.** Its median sits under the budget, but 3 of its 8 runs were over it. If the after-run misses it, the profile names the cause; the measured suspect is `rg`'s JSON parsing on the main thread ("Not in this spec"), which then moves into this spec.
- **Why input latency isn't under 16 ms.** As measured, it includes the wait for the next frame, which no page at 60 Hz can avoid. Two frames (33 ms) means a keystroke shows in the next frame or the one after. The part desk controls, main-thread work while other panes stream, is bounded by the zero-render and 20% budgets.

### How it is enforced

- **In `bun test`, offline, about 10 s, on the fake model** (HK). The ceilings are loose enough that a loaded machine doesn't flake them, while today's code fails every one:
  - **Server** (`test/perf/isolation.test.ts`, with its own 30 s timeout, since Bun's default is 5 s): one light and 6 heavy `mix` threads for 4 s (in CI, 4 to 6 by the runner's cores, so every kind still runs), over a 10k-file temp tree, with the real sandbox (skipped where the sandbox isn't available, like the sandbox tests; ED's `DESK_REQUIRE_SANDBOX=1` makes it fail instead). Event delay p99 ≤ 50 ms; light turn p50 ≤ idle p50 + 50 ms; every heavy thread finishes at least one turn. On failure it prints every metric.
  - **The heavy work is smaller than the full run's,** so every kind can finish a turn in 4 s: stream 256 KB in 1,000 deltas, `head -c 10000000`, the 10k tree. (With the full run's 2 MB stream, a stream thread needs about 7 s per turn, and the review's 4 s run finished 0.)
  - **Measured in that shape** (the review, load 8 to 11, two runs each): the prototypes gave event delay p99 8 to 10 ms, light turn idle + 4 to 8 ms and 2 to 11 turns per heavy thread, with or without the listing Worker. Today's code gave 291 to 309 ms, idle + 1.5 s and no heavy turn.
  - **Browser** (`test/web/isolation.test.tsx`, counts not times): three panes, two streaming 1,000 deltas each while one also receives 200 tool events on a 1,000-event thread. The idle pane renders 0 times; the streaming pane's history rows render 0 times; listeners hear once per animation frame (a fake rAF); the live reply lexes no more than its last two blocks per delta; the long thread renders at most 200 rows.
  - EK's standing performance test (tonight.md) stays as it is.
- **The full run** (HA's scripts), by hand or in UAT, against every row of the table. Results go to `bench/results/isolation-<date>-<commit>.json`. Before and after are paired: `--ref <commit>` runs both, back to back per scenario, at the same load.

## Packages

The same rules as every spec:
- at most 150 lines of code and 150 of tests per commit;
- shared types change only additively, and the commit body reports it;
- tests and typecheck pass before every commit (`bun test --timeout 20000` under load);
- no new dependency, no network in tests;
- never edit a guard-rail file (`src/sandbox/` and the others in tonight.md's list);
- report what you decided yourself.

### HA: the isolation bench (4 commits, wave 0; new files only)

Ported from the measurement harness. It imports desk's modules and changes nothing in `src/`. Per-path counters aren't ported; attribution uses `bun --cpu-prof-md`.
- **Commit 1: `bench/isolation/desk.ts`.** Builds a desk in process from a given `src` folder, wired as `serve.ts` wires it, with a temp `DESK_HOME`. A scripted model streams light answers and heavy turns. A 2 ms probe records event delay. A bus wrapper stamps each frame's publish time.
  - Tests: an injected 100 ms block shows as a stall of at least 100 ms; the light script answers in 8 chunks.
- **Commit 2: `bench/isolation/run.ts` and `tree.ts`.** One tab (or 4) over a real WebSocket. Kinds `stream`, `cmd`, `walk`, `spawns`, `mix`; N of 1, 3 or 6; 15 s by default. Reports every server metric in the budget, plus CPU (desk and children), MB sent to the tab and RSS, as JSON. `tree.ts` makes the 50k-file, 500-folder tree in a folder you name.
  - Tests: a 1 s `stream` run reports every metric with a nonzero count; `tree.ts` makes the same tree twice.
- **Commit 3: paired runs.** `--ref <commit>` checks that commit out to a temp worktree and runs each scenario there and on the working tree back to back, recording the load average beside each. `--budget` exits 1 if a row misses.
  - Tests: the budget check fails on a hand-made result over budget and passes on one under it.
- **Commit 4: the page bench.** `bench/isolation/page/serve.ts` serves desk with the heavy model (`heavy steps=S chunks=C delay=D`) and a bench-only page entry. Its script sets the pane layout, sends the heavy messages, records frame intervals, long tasks and input latency for 8 s, then posts the numbers to that bench server, which writes them to `bench/results/`. Nothing of it is in desk's own page or the binaries.
  - Tests: the heavy script's message parses; the bench route exists only in the bench server.
- **Then, before wave 1:** a baseline run of both, committed to `bench/results/`.

### HB: frames encoded once and sent at screen speed (2 commits, wave 2)

- **Commit 1: `live.ts`, one subscription for every socket** (after EA).
  - One bus subscription loops over the live sockets and sends the same string to each. A socket joins the set where EA subscribes it: at the end of its replay, in the same turn as `synced` and the snapshots.
  - **A backed-up socket skips deltas.** Over 1 MB queued, a socket gets no `live.text` and is marked behind. When Bun calls `drain`, it gets one `live.snapshot` per running reply. Durable events and every other frame are never skipped. EA's close on a dropped send and its 16 MB backstop stay.
  - Tests: with 4 fake sockets, one frame is stringified once and every socket gets the same string; a backed-up socket gets every durable event in order and no `live.text`, then a snapshot holding the full text at drain; the existing "closing the socket unsubscribes it" test checks the socket leaves the set.
- **Commit 2: `reply.ts`, deltas coalesced per reply** (after CL and EQ).
  - `RunningReply` gains `pending`. A delta appends to `pending` only; a 16 ms timer publishes `pending` as one `live.text` and then moves it onto `reply.text`.
  - **So `reply.text` holds only text already published.** `snapshots()` sends `reply.text`, so a tab that joins (goLive) or catches up (commit 1's drain) while text is pending gets it once, from the next `live.text`, never twice. (The prototype appended each delta to `reply.text` at once; a tab joining between two flushes would have shown the pending text twice.)
  - It is flushed before a `live.status`, when the stream ends, and before `msg.assistant` is appended, so the last text always arrives before the final event. A retry clears the timer and empties `pending` and `reply.text` before its empty snapshot, so no text from a failed attempt is sent after it.
  - Coalescing changes only live frames. `msg.assistant` is still stored exactly as the API returned it.
  - Tests (fake clock): 1,000 deltas in 100 ms give at most 8 frames whose text joins to the same string; a status flushes first; Stop sends what was pending; a socket that joins between two flushes ends with the full text exactly once; `rules.test.ts`'s "stream-level overloaded error" test now checks that no text from the failed attempt follows the snapshot.
  - Invariant 4 holds: the buffer lives on `RunningReply`, inside reply.ts.

### HC: command output without copies (1 commit, wave 1)

- `capture()` in `run-command.ts` keeps references to chunks, drops whole chunks off the front of the tail while the rest still covers 32 KB, and joins once when the stream ends. The head, tail and dropped count stay exactly as today.
- Tests (new `test/tools/capture.test.ts`, because ED owns `run-command.test.ts`): random chunk sizes give the same head, tail and count as the old algorithm; J's `head -c 50000000 /dev/zero` memory test still passes.

### HD: listings off the main thread (2 commits; commit 1 in wave 1, commit 2 in wave 2)

- **Commit 1: `list_files` yields** (after CF commit 2). The glob runs in slices of 2,048 paths with a yield between, and `lstat` runs through `fs/promises` in batches of 256. The output is unchanged.
  - Tests: on a generated 20k-file tree, the longest stall during a listing stays under 50 ms (a 2 ms probe); output identical to the synchronous version on a fixture with symlinks and hidden folders; Stop between batches ends the call.
- **Commit 2: the listing in a Worker** (only if CN isn't approved; open question 4). New `src/tools/list-files-worker.ts` runs the walk, glob, stat and sort, and posts back at most 500 paths and the total. Stop terminates the Worker. If a Worker can't start, commit 1's path runs.
  - **The checks stay where they are.** `list_files` still resolves `path` with `insideWorkspace` on the main thread, which refuses a root outside the workspace or inside a hidden path. Only then does it pass the Worker that real root, the glob, `hiddenPaths()` and the skipped folder names. The model's input reaches the Worker only as the glob, which is matched against paths the walk built.
  - **The Worker imports CF commit 2's walk; it never copies it.** The prototype re-implemented the hidden check inside the Worker, which is how two rules drift apart. If CF's module pulls in something a Worker can't load, CF's prefix check moves into a plain function that both import.
  - Measured (review): a Worker starts and answers in 1 to 2 ms; six idle Workers add about 20 MB.
  - The compiled binary needs the worker as an extra entry point in `scripts/build.ts`.
  - **A rule bent:** `Worker` is a web API that Bun has and Node lacks as a global. It stays in these two files.
  - Tests: output identical to commit 1's on the fixture; a hidden folder inside the workspace is never listed; Stop ends a 20k listing within 100 ms; 6 listings at once keep the longest stall under 50 ms.

### HE: commits without fsync (1 commit, wave 1; only if the owner says yes)

- `openDb` sets `PRAGMA synchronous = NORMAL` beside WAL (after EH, which owns `db.ts`).
- **What it keeps:** the database stays consistent, and nothing is lost when desk crashes or is killed.
- **What it gives up:** the last few commits can be lost if the OS crashes or the power fails.
- Tests: after `openDb`, `PRAGMA synchronous` reads 1 and `journal_mode` reads `wal`.

### HF: one render per animation frame (1 commit, wave 1)

- After EB merges. Not built at the same time as EL or ET, which also edit `store.ts`.
- After `synced`, `apply` still updates state for every frame, but adds the changed keys to a set and notifies once per `requestAnimationFrame`. Without `requestAnimationFrame` (tests), it notifies at once, so existing tests don't change.
- While desk's browser tab is in the background, rAF doesn't run, so no render work happens until you come back, then one.
- Tests: with a fake rAF, 100 frames notify each listener once, with every changed key; without rAF, behaviour is as today; a component reads the final state after the flush.

### HG: the live reply lexes only its tail (1 commit, wave 1)

- After EC. `StreamingMarkdown` in `markdown.tsx` keeps the tokens of finished blocks and lexes from the start of the last two blocks on each render. Each block is a memoised component.
  - **Why two blocks stay open:** a later line can change the block before it, as when "3." turns out to continue the list above.
  - If the text doesn't extend what was lexed (a retry's empty snapshot), it lexes the whole text again.
  - The final `msg.assistant` replaces the live text and is lexed whole, so a slip could only last while the reply streams.
- EK's `LiveReply` uses it (one line in `chat-view/chat.tsx`).
- Tests: the prefix check from the measurement (lists, tables, quotes, setext headings, `\r\n` and tabs, in chunks of 1, 3, 7 and 20 characters; 965 steps, 0 differences) as a test; a lexer spy sees at most the last two blocks' characters per delta; a shorter text relexes whole.

### HH: long threads render their newest 200 events (1 commit, wave 2)

- After EK, in `chat-view/chat.tsx`. Not built at the same time as EW, which edits the same file.
- Only the newest 200 events render, with "Show earlier messages" above them, which adds 200 more.
- **While the reader is scrolled up, the window's start is frozen** (kept by event id), so rows don't drop off the top under them. At the bottom, the window slides.
- Tests: a 1,000-event thread renders 200 rows; the button shows 400; scrolled up, a new event removes no row above; at the bottom, it does.

### HI: each pane hears only its own thread (1 commit, wave 2)

- After EL, in `panes/shell.tsx`.
- Each tab is a `TabLabel` that reads `useThreadLabel` and `useRunning` for its own thread. `LeafView` calls no hook that returns the whole thread list. The sidebar still re-renders once per flush, because it sorts by `updatedAt`; that costs O(threads), not O(history).
- Tests: with three panes open, 500 events in one thread re-render neither of the others' `LeafView` or chat (a counting renderer); a tab's title and running dot still update for its own thread.

### HJ: a tab gets full events only for the threads it shows (4 commits, wave 3; only if the owner approves tonight.md's O18)

This is what Z first specified ("subscribe and unsubscribe per thread") and what its as-built note set aside.

**Why the client store changes too.** Today the store drops any event at or below its one global cursor (`store.ts:51`). Once a tab skips some threads' events, that rule would refuse a skipped thread's history when it is replayed later, and a tab that dropped mid-replay would resume from a cursor past the part it never got. So each thread gets its own "held up to" cursor, and the server says when a thread is complete.

- **Commit 1: the server filters.** `hello` gains an optional `watch: string[]`. Checked with zod at the boundary (at most 64 ids; unknown ids are ignored).
  - **No `watch` gets everything, as today.** An empty list gets summaries only.
  - **Summary events:** `thread.created`, `thread.renamed`, `thread.archived`, `execution.started`, `execution.ended`, `event.redacted`, `msg.user`, and any type a package adds to the one `summaryTypes` list in `live.ts`, such as AC's peer marks. `msg.user` is there because the sidebar and tabs label an untitled thread by its first message (EL's `useThreadLabel`); user messages are small next to replies and tool output.
  - For a thread outside the set, a socket gets only its summary events, and no `live.*` frame or snapshot.
  - EA's paced replay selects summary types in SQL for threads outside the set, so it never reads or parses their 2 MB replies.
- **Commit 2: the server adds a thread.** A `{type: "watch", threads: {id, after}[]}` frame replaces the set (zod: same limits, `after` an integer ≥ 0).
  - **A newly added thread is replayed from its `after`,** with `WHERE thread = ? AND cursor > ?` (the `events_thread_cursor` index), paced as EA paces a replay. While it replays, the socket gets no live frame for that thread; the replay delivers them.
  - **At the end of that replay, in the same turn:** the thread joins the socket's set, the socket gets `{type: "watching", thread}`, and the thread's snapshot if it is running. So nothing is lost or doubled.
  - Replays on one socket run one at a time, in the order asked. A thread removed before its replay ends is dropped from the queue.
  - Types (additive, report them): `hello.watch?`, the `watch` client frame, the `watching` server frame.
- **Commit 3: the client.**
  - **Per-thread cursors.** The store keeps, per thread, the cursor of the last event it holds. An event joins a thread's list only if its cursor is above that one. The global cursor stays the highest cursor received, for `hello`.
  - **Summaries apart from history.** A summary event of a thread not being watched updates only the thread list, never the thread's events. The one exception is `event.redacted`: it blanks its target in whatever the store holds, watched or not, so no redacted text waits in memory for the thread's next replay. The thread list applies only summary events, each only if it is newer than the last one it applied for that thread, so a replay can't move it backwards. The store keeps each thread's first `msg.user` text (redacted when its `event.redacted` arrives) for `useThreadLabel`, in `ClientState`, not in `types.ts`.
  - **Joined threads.** A thread is complete once `watching` arrives for it. `hello` on a reconnect lists only threads that are complete; after `synced`, the store sends a `watch` frame for the rest, each from the last cursor it holds. A first load sends `watch: []`, so it replays only summaries, then asks for the threads on screen.
  - Each mounted chat registers its thread; the store sends at most one `watch` frame per animation frame, and only after `synced`. A thread that leaves the set keeps what the store holds; showing it again replays only what it missed.
  - **The sidebar sorts on summary events only,** for every thread, so a thread on screen and one off screen are ordered by the same rule. The sidebar then re-renders on a reply's start and end, not on every event.
- **Commit 4: tests.**
  - A socket watching B gets none of A's deltas or tool events, only A's summary events.
  - Watching A mid-stream gives its whole history, then `watching`, then live frames, with no gap and no double when events are appended during the replay.
  - A socket that closes in the middle of A's replay, then reconnects, ends with A's whole history in order (the store's per-thread cursor, not the global one, decides).
  - An untitled thread off screen is labelled by its first message; after its redaction, the label is redacted.
  - A thread off screen keeps its place in the sidebar while it runs, and moves at its start and end.
  - A `hello` without `watch` behaves exactly as today.
- **Measured basis:** a tab showing only the light thread received 47 to 64 MB of other threads' data in 15 s. The gain itself is unmeasured, so HJ ships only if HA's run shows it.

### HK: the budget, enforced (1 commit, tests only, wave 3)

- `test/perf/isolation.test.ts` and `test/web/isolation.test.tsx`, as in "How it is enforced".
- It lands only when CF, CL, HB, HC, HD commit 1, HF, HG, HH and HI have merged, because the server test fails before them. It doesn't wait for HD commit 2 or CN: the test's shape passed without the Worker.

## Build order

Each wave's packages are built in parallel worktrees. A package also waits for the named packages of other specs; those are listed so the orchestrator can schedule it at the first slot where its files are free.

| Wave | Packages, in parallel | Edits | Needs |
|---|---|---|---|
| 0 | HA bench, then the baseline run | `bench/isolation/*`, `test/bench/isolation.test.ts` | nothing |
| 1 | HC · HD commit 1 · HE · HF · HG | `tools/run-command.ts` · `tools/list_files.ts` · `store/db.ts` · `web/store.ts` · `web/markdown.tsx` | HA's baseline. HD: CF commit 2. HE: EH and the owner's yes. HF: EB, and not beside EL or ET. HG: EC |
| 2 | HB · HD commit 2 · HH · HI | `http/live.ts`, `loop/reply.ts` · `tools/list-files-worker.ts`, `tools/list_files.ts`, `scripts/build.ts` · `chat-view/chat.tsx` · `panes/shell.tsx` | HB: EA; CL and EQ for commit 2. HD 2: HD 1, the CN decision, EI. HH: EK, and not beside EW. HI: EL, and not beside ES or EV |
| 3 | HK · HJ | tests only · `http/live.ts`, `types.ts`, `web/socket.ts`, `web/store.ts`, `chat-view/chat.tsx` | HK: CF, CL, HB, HC, HD commit 1, HF to HI. HJ: O18 approved, HB, HF, HH, HI; merges after HK and keeps it green |
| 4 | After-runs of both benches, committed; UAT G110 to G115 | `bench/results/`, `docs/uat/` | all |

**Order of payoff:** CF commit 1 first, by far (open question 1). Then HF and EB/EK/EL in the browser, then CF commit 2 and HD for big repos, then HB, then HJ.

## The desk invariants, checked

| Invariant | How this spec keeps it |
|---|---|
| 1. The event log is the truth | No new state outside events except what may vanish: the coalescing buffer (live text, never durable), per-socket watch sets, CL's cache, the client's per-thread cursors. Nothing durable is lost or reordered: HB skips only `live.text` and sends a snapshot of published text at drain; HF delays notifications, never the order state is applied in; HJ withholds a thread's events only until its replay, which runs by cursor and joins in the same turn; EA closes a socket rather than drop a frame, and the reconnect replays from the store's cursors. |
| 2. History is append-only | Nothing touches stored events. |
| 3. The request builder is pure | Untouched, so request N stays a prefix of request N+1. CL feeds it byte-identical events. Coalescing changes live frames only; `msg.assistant` is stored exactly as the API returned it. |
| 4. One owner for reply state | Coalescing lives on `RunningReply` in reply.ts. The browser's `useRunning` reads the projection; it tracks nothing. |
| 5. Nothing whose cost grows with history on the request path | CL removes the re-reads. HB's cost is per delta, and a snapshot's per reply. HJ's per-thread replay runs when a pane opens, not on the request path. HH caps per-event render cost at 200 rows. |
| 6. Security | The guard on `/api/live` is unchanged; `watch` and `after` are validated at the boundary. `list_files` never ran under the OS sandbox; in the Worker it keeps today's rules: `insideWorkspace` checks the root on the main thread first, and the Worker imports CF's walk with the same hidden paths, so it is no weaker. Markdown still renders through React elements, never HTML. CF is a guard-rail change the owner makes. |

## What desk does not adopt, and why

| Idea | Why not |
|---|---|
| **A process per chat**, the literal "terminal pane" | The measured damage came from a few blocking paths, not from sharing a thread. With them fixed, the light chat answers within 26 ms of idle beside 6 heavy chats. A process per chat would split the single writer and the one owner of reply state (invariants 1 and 4), and cost about 34 MB of memory each (the harness desk's RSS). Open question 6 |
| **The reply loop in a Worker** | It owns reply state and the single writer, and with the fixes it is cheap: desk's own CPU per heavy thread measured 3 to 12% for stream, spawns and cmd. Tools that walk or parse move instead (HD) |
| **Rust for any of this** | Every fix uses Bun built-ins. The process table through `bun:ffi` equalled Rust (editing.md). Native walk and search are editing.md's decision (CN, CO), not this spec's |
| **Async `Bun.spawn("ps")`** | It keeps the loop free (1.4 ms lag) but still costs 54 ms and a process per exit. libproc is strictly better |
| **Batching appends per tick** | About 0.2 ms per event saved, and it would break "published only once committed" in reply.ts. Live text never touches SQLite |
| **A Markdown Worker or WASM lexer** | 1.6% of the main thread after the fixes; the cost was the algorithm, not the speed |
| **`content-visibility: auto` on messages** | Not measured; frames were already at 60 fps after the fixes |

## Not in this spec

- Parsing `rg`'s JSON off the main thread. Part of walk x6's remaining 151 to 531 ms p99; CE reshapes search and CO may replace rg. Revisit if HA's after-run misses the walk row or shows it on top.
- `hiddenPaths()` reading the home folder on every spawn and walk. editing.md's CF keeps it per call on purpose.
- Copying each thread's array at most once per flush after `synced` (C5's remaining half, about 8 lines, not prototyped). Not visible at today's sizes.
- Narrow screens: panes that aren't focused stay mounted with `display: none` and still render once per flush. Not measured.
- `read_file` hashing in a Worker: 22 ms per 10 MB, only for big files.
- A self-edit in one chat restarting desk for every chat: AA's drain covers it.

## Golden paths

| # | Do | Expect |
|---|----|--------|
| G110 | Two panes. In A: "Run `yes \| head -c 50000000 \| wc -c` six times, one command per step." While it runs, in B: "Say hi in one line", then type a sentence in B's composer. | B's answer streams as smoothly as when A is idle. Every key shows as you type it. A's steps keep finishing. |
| G111 | Make a big tree: `bun bench/isolation/tree.ts ~/desk-tree-50k`. A chat in that workspace: "List every .txt file three times, then search for needle." Meanwhile use B as in G110. Then start another listing in A and press Stop. | B behaves as in G110. The listings finish. Stop ends the listing within 1 s. |
| G112 | Six panes: four chats write 3,000-word stories, one runs G110's commands, the sixth is idle. Type a paragraph in the idle pane and scroll its history. | No visible stutter while typing or scrolling; the idle pane's tab doesn't flicker; the stories keep streaming. |
| G113 | Start two long stories, switch to another browser tab for two minutes, and come back. Then reload. | Both stories are complete when you return, and the reload shows the same messages; none is missing. |
| G114 | Open a thread with more than 760 events. Scroll up while it streams a new reply, then click "Show earlier messages". | It shows within 1 s. The text under you doesn't move while the reply streams. The button shows the earlier messages. |
| G115 | (With HJ.) Repeat G112, then open one of the story chats in the idle pane. | In DevTools, the idle tab's WebSocket frames carry no `live.text` for threads not on screen. The opened chat shows its whole history, then streams on. Reload while the stories stream: every thread in the sidebar shows its title or first message, and each pane fills in with no message missing. |

## Done means

- HA to HK are merged with `bun test` and `bun run typecheck` green. HD commit 2, HE and HJ are reported as built or as left out by the owner's answer.
- CF, CL, EA, EB, EC, EK and EL have merged (this spec's budget depends on them).
- HK's tests pass on this Mac.
- **The full run, at load average under 12:** `bun bench/isolation/run.ts --ref <baseline> --budget` passes every server row (the p99 turn and the longest stall on the median of 3 runs), and the page bench passes every browser row. Both results are committed to `bench/results/`, before and after, with a short note in `bench/results/README.md`. A target (150 ms p99 turn, 100 ms stall) that isn't met is listed with its cause.
- G1 to G32, G51 to G54 and G110 to G115 pass in Chrome, logged in `docs/uat/runs.md`.
- The "Desk docs" artifact shows this spec (`show-docs`).

## Open questions for the owner

1. **Apply CF commit 1 (the libproc process table) first, ahead of everything else here and in editing.md's wave 1?** It is a guard-rail change in `src/sandbox/`, so you apply or approve it. It removes the cause behind 67 to 97% of main-thread time in every command-heavy case, and in the paired runs the light turn went from 8.6 to 10 s to 59 to 72 ms with it and the other fixes on. **Recommendation: yes, first.** Its test checks the table against `ps`.
2. **`synchronous = NORMAL` (HE)?** A desk crash loses nothing; an OS crash or power loss can lose the last few commits, which are the event log's newest events. Under walk x6, commits were 17% of main-thread samples, but the gain was hard to separate from noise. The review's walk x6 runs hint at it without proving it: longest stall 128 to 357 ms without NORMAL (3 runs), 128 to 140 ms with it (2 runs). **Recommendation: not yet.** Run HA's bench after wave 2 with and without it; adopt it only if it cuts the walk or mix stall or p99 by at least 20%.
3. **Per-thread subscription (HJ; tonight.md's O18)?** It is the only change that stops a tab paying for threads it doesn't show (47 to 64 MB per 15 s), and it is the closest thing to "each pane is its own terminal". It changes the `hello` contract, adds a `watching` frame, moves the browser store from one cursor to one per thread, and wasn't prototyped. **Recommendation: approve the design now, build it last (wave 3), and keep it only if HA's after-run shows a gain** in the stream rows or in bytes per tab.
4. **The `list_files` Worker (HD commit 2) if you approve native code (editing.md question 12)?** CN's native walk already runs off the main thread. **Recommendation: build HD commit 1 in any case. Build commit 2 only if you choose editing.md's option C or D**; with A or B it would be a second off-thread path for the same job.
5. **Input latency budget at two frames (33 ms p95) rather than 16 ms?** As measured, the number includes waiting for the next frame, which alone can be 16.7 ms. **Recommendation: two frames, with the zero-render and 20% JS budgets** bounding the work desk itself does.
6. **A process per chat, to match the terminal-pane picture literally?** **Recommendation: no.** The measured fixes get the light chat within 26 ms of idle beside six heavy chats, without splitting the single writer or the reply owner. Revisit only if HA's after-run still shows garbage-collection stalls over 100 ms as the top cost; then move more tools, not the loop, into Workers.

## Review log

**2026-12-16, adversarial review** (against CLAUDE.md, `docs/principles.md`, editing.md's CF, CK, CL and CN, tonight.md's EA, EB, EC, EK, EL and O18, `src/http/live.ts`, `src/loop/reply.ts`, `src/web/store.ts`, `src/web/socket.ts`, `src/tools/list_files.ts`, `src/tools/paths.ts`, `src/sandbox/index.ts`, the measurement notes and their prototypes). The review re-ran the server harness on this Mac (i9-9980HK, load 8 to 17): 11 full runs and 7 runs of HK's test shape, with a scaled copy of the harness in `/private/tmp/claude-501/s/600954905392/scratchpad/isolation/review/`. Each finding and what changed:

1. **Coalescing would have doubled text in a joining tab.** The prototype added each delta to `reply.text` at once and kept the unsent part in `pending`; `snapshots()` sends `reply.text`, so a tab that joined (or caught up at drain) between two flushes got the pending text in its snapshot and again in the next `live.text`. Fixed: `reply.text` holds only published text; the flush moves `pending` onto it; a test joins between flushes (HB commit 2).
2. **HJ would have lost history.** The browser store drops every event at or below its one global cursor, so a thread replayed after it was skipped would have been refused, and a tab that dropped mid-replay would have resumed past the part it never got. Fixed: per-thread cursors in the store, a `watching` frame when a thread's replay ends, `hello` listing only complete threads, and a `watch` frame that replays each other thread from its own cursor (HJ commits 2 and 3, and a reconnect-mid-replay test).
3. **HJ would have broken the sidebar.** Untitled threads are labelled by their first `msg.user` (EL's `useThreadLabel`), which HJ didn't send for threads off screen, so they would all have read "New thread". Their order would also have mixed two rules: every event for threads on screen, summary events only for the rest. Fixed: `msg.user` is a summary event; the store keeps the first one's text (and redacts it); the sidebar sorts on summary events for every thread. A first load now asks for summaries only, then the threads on screen, which is where HJ saves the most. Summary-only replay filters by type in SQL. An `event.redacted` blanks its target even in a thread off screen, so no redacted text waits in the browser for the next replay.
4. **HK's server test couldn't pass as written.** With the full run's 2 MB stream, a stream thread needs about 7 s per turn; the review's 4 s mix x6 run finished 0 stream turns, so "every heavy thread finishes a turn" failed even with every fix. Fixed: the test's heavy work is scaled down (256 KB stream, 10 MB command output, 10k tree). Measured in that shape: event delay p99 10 ms, light turn idle + 8 ms, 2 to 11 turns per heavy thread with the fixes; 291 to 309 ms, idle + 1.5 s and 0 turns without. It passed without the listing Worker, so HK waits only for HD commit 1. It also needs its own timeout (Bun's default is 5 s), and the skip wording was inverted.
5. **The walk x6 budget was set from its best run.** The table used the paired run (302 ms p99 turn, 233 ms stall); across 8 Worker runs those were 151 to 531 ms and 128 to 510 ms, and the review's first re-run missed both (402 ms, 357 ms). With about 70 turns a run, p99 is one sample. Fixed: the p99 turn and the longest stall are judged on the median of 3 runs (walk x6 medians about 330 and 270 ms), and the walk row is named as the one most likely to miss, with its next lever.
6. **Frame delay's ≤ 10 ms budget failed at the usual load.** Walk x6 measured 8 to 16 ms p99 in the review's runs. The socket still isn't the cost; the bench's tab is a process competing for 9 busy cores. Fixed: ≤ 20 ms, and the claim in "What the owner feels".
7. **"A quiet machine (load under 8)" doesn't exist here.** Other agents keep this Mac's load near 8. Fixed: the budget holds at load under 12, where the review measured it; Done means says the same.
8. **The listing Worker re-implemented the hidden check.** The prototype copied the prefix test into the Worker, so CF's rule and the Worker's could drift. Fixed: the Worker imports CF commit 2's walk; `insideWorkspace` still checks the root on the main thread first; the invariant 6 row says `list_files` never ran under the OS sandbox rather than "no sandbox". Measured: a Worker starts in 1 to 2 ms, six idle ones add about 20 MB.
9. **Smaller fixes:** EA's and HB's `drain` handler is one handler (Asks of other packages); HB's join point is EA's, not "today's"; invariant 3 now states the prefix rule and that coalescing never touches `msg.assistant`; invariant 1 says how each of HB, HF, HJ and EA keeps every durable event, in order; open question 2 carries the review's weak hint for HE; G115 reloads mid-stream.

**Checked and unchanged:** every fix is backed by a measurement or a named prototype, except HJ (said so); no fix duplicates editing.md's CF (rows 1 and 2a belong to it; HD commit 1's async `lstat` and glob slices are not in CF; CF commit 3 keeps `hiddenPaths()` per call, as "Not in this spec" says); HF applies every frame in order and only delays notifications; HB never skips a durable event; the light turn p50 held at idle + 0 to 9 ms in every review run; the browser numbers stand as measured. The browser notes say "Apple Silicon", but both desks were served on this Mac's 127.0.0.1, so the spec's machine line stands.

Left open for the owner: open questions 1 to 6. HJ is still unprototyped; its design now covers reconnects and the sidebar, but the gain is unmeasured.
