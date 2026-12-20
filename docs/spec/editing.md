# Editing spec: fast, reliable reading, editing and code intelligence (P1)

Goal: desk reads, edits and understands code as well as the best agents, and proves it with numbers. The owner asked for it: "I want to be as performant as oh my pi". Concretely:

1. **Edits land the first time, or the refusal says exactly how to fix them.** No silent wrong edits, and no blind re-reads.
2. **The model hears about errors without spending a turn.** After an edit, the language server's new errors come back in the edit's own result.
3. **The model can navigate code by meaning:** definition, references, symbols and rename, from language servers that run in the sandbox.
4. **Output is lean and never loses its middle.** Reads and searches stop at whole lines and say how to continue.
5. **A benchmark shows where desk stands,** on the fake model and on the real one. It reports edit success, turns per task, tokens and wall time, and compares desk with oh-my-pi on the same tasks.
6. **desk's own time per turn is small,** without giving up the sandbox: about 0.3 s for a typical 10-step turn, down from about 3.3 s (both projected from measured parts; see "Raw speed: native code").

"Fast" means fewer model turns first, because a model turn takes 5 to 30 s. Raw speed is a goal too. The owner, 2026-12-15: "if we need to change the code to be rust or whatever, we can do that as well. but whatever makes it performant is all i care about." So native code is allowed wherever it measurably wins, and TypeScript stays wherever it is enough.

Read first: `docs/principles.md`, `CLAUDE.md`, `docs/spec/m3.md` (the sandbox), `docs/spec/m5a.md` (pinning, `describe`, `threadSetup`, trust), `docs/spec/chats.md` (file claims), `src/types.ts`, `src/tools/`, `src/loop/reply.ts`, `src/sandbox/`.

**Starts only after M3 is merged** (`sandboxedSpawn`, `decide`, checkpoints). It doesn't need M5a. Where M5a's `threadSetup` and `ToolDef.describe` (package BA) exist, this spec uses them. Where they don't, it adds one line to the thread-creation route instead.

Package letters run from **CA** to **CP**, and golden paths from **G73** to **G88**, because M7 already uses up to G72 and quality.md starts at DA and G90.

## Sources

- **oh-my-pi (omp)**, `can1357/oh-my-pi` at commit `b9a42ec`, read 2026-12-15/16. It was read only, never built or run. **Licence MIT** (Mario Zechner, Can Bölük, Stencil Labs). MIT is compatible with desk's Apache-2.0 as long as the copyright and permission notice travel with any substantial part copied. desk ports ideas, not files. omp's engine is Rust in files over 2,000 lines, and its TypeScript leans on omp-internal packages. The one thing desk copies is benchmark fixture data (package CA). Paths below that start with `coding-agent/` are under omp's `packages/`.
- **Other agents,** read from source and docs: Claude Code (tools reference, code-intelligence plugins), Anthropic's `text_editor_20250728` tool doc, Codex `apply_patch`, aider (editblock, repomap, leaderboard), opencode v1.0.0 and its rewrite, Charm Crush, Serena, Zed, Cline and Roo, Amp and Sourcegraph Code Finder, Cursor apply and semantic search, and Morph and Relace.
- **Hashline evidence:** stencil.so/blog/the-harness-problem (the author's own benchmark), nwyin/edit-bench (an independent replication), YuGiMob/pi-edit-benchmark (2,079 runs, results committed), and arXiv 2609.11957.
- **desk's own measurements,** at HEAD on 2026-12-15, when M7 (self-editing as a core feature) was added to the specs, on the owner's Mac, made by importing desk's real tool modules into a scratch script. Nothing in desk was changed.
- **desk's profile and native prototypes,** 2026-12-16, on main as of the real-model check of T's thinking drop, on the owner's Intel Mac (i9-9980HK, macOS 14.4, Bun 1.4.5, rg 15.1.0). The profile ran a frozen copy of `src` with a fake HOME, `DESK_LLM=fake` and an instant scripted model, so desk's own time is measured with the model excluded. The prototypes are Rust (a `bun:ffi` library and a Node-API addon) benchmarked against desk's real code, with outputs compared on every search and list case. Nothing in desk was changed. The two reports live in a scratch folder outside the repo; every number this spec uses from them is copied into "Raw speed: native code".
- **omp's Rust natives** (`crates/xfs`, `crates/shell`, `crates/natives` under omp's repo root), read only as a reference, never built or run.

Vendor and author numbers below are self-reported unless marked otherwise.

## Where desk is today

| Thing | Today | Problem |
|---|---|---|
| `edit_file` | Exact `old_text` → `new_text`, unique unless `replace_all`. Refuses a file not read or changed since it was read (whole-file sha256 in `ctx.seen`). On a miss it says how many lines match once whitespace is trimmed. 1.2 ms. | No CRLF handling: a multi-line `old_text` on a CRLF file can never match. Pasted `N\t` line prefixes, empty files and already-applied edits get the generic miss message. Only one replacement per call. The result says "replaced 1 occurrence" and shows no lines. |
| Stale file | Refused: "read it first, it changed since you saw it". | Correct and strict, but after any command touches the file (a formatter, `sed`, `git checkout`) the model needs a whole extra read. |
| `read_file` | `N\tline`, default 2,000 lines, 0.5 ms. | The 30,000-character output cap cuts the middle with no offset hint. `m7.md` (887 lines) loses 73,226 characters silently, and one long minified line fills the cap. |
| `search` | `rg --json` in the sandbox, at most 500 matches, `path:line: text`. 123 ms median, of which rg is 35 ms. | Unsorted, so output order varies. Output is ungrouped, and a busy pattern hits the cap with its middle cut. An invalid regex costs a turn. No context, files-only or case option. |
| Spawning | `sandboxedSpawn` costs 104 ms per call. sandbox-exec itself is 22 ms. | About 80 ms is the post-exit `ps -A` scan, run twice and synchronously (37.7 ms each with 788 processes). Every search and command pays it. |
| `list_files` | `walkFiles` takes 105 ms over desk's 1,888 files. | `isHidden` realpaths every entry. Without it the walk takes 31.6 ms. |
| desk's own time per turn | About 3.3 s for a typical 10-step turn at 2,000 events, 5.7 s at 20,000 (2026-12-16 profile, model excluded). | 58% is the `ps` scan above, 15% `sandbox-exec`, 12% checkpoint git, 7% re-reading the whole thread, 6% `list_files`. The thread re-reads break invariant 5. See "Raw speed: native code". |
| Diagnostics | None. | "Fix this type error" takes 5 model turns: typecheck, read, edit, typecheck again, answer. |
| Navigation | `search` only. | No definition, references or rename. |

## What desk adopts, in order of expected gain

Turns saved and failed edits avoided come first; raw speed comes last. The benchmark (CA) isn't a gain by itself, but it is built first, because every claim below must be measured against a baseline taken before anything changes.

| # | Change | Expected gain | Evidence | Package |
|---|---|---|---|---|
| 1 | **New errors in the edit's own result** (language-server diagnostics after `edit_file` and `write_file`) | −1 turn per edit-and-verify round: "fix a type error" goes from 5 turns to 4, or from 4 to 3 if the error was pasted, and each further fix round saves one more | desk's 5-turn trace. Claude Code ("Found N new diagnostic issues"), opencode v1 (3 s wait), Crush (5 s, 10 per section) and omp (diagnostics on write by default, `coding-agent/src/lsp/settings.ts`) all do it. omp's bench header: a hashline edit applies in under 2 ms, and the main cost of a slow edit is waiting for diagnostics, which is why omp leaves them off for `edit` by default (`coding-agent/bench/edit-lsp-writethrough.bench.ts:1-21`). Serena turns it off, because edits often break things on purpose for a moment. So desk shows only *new errors*, and it can be switched off | CG, CH |
| 2 | **Edits that land, or say exactly how to fix them:** CRLF-safe matching, pasted line numbers removed when that can be verified, closest lines on a miss, "already applied", "empty file", and a `line` hint for duplicates | Fewer failed edit calls and retries | nwyin: ~8 of 20 failures were line-number prefixes pasted into `old_text`, and ~11 were made-up content. pi-edit-benchmark: the built-in edit scored 0/7 on empty files. Claude Code issue #164 (CRLF). aider's "did you mean" lines and its "REPLACE lines are already in the file". Roo's and Zed's line hints. opencode's rewrite matches the LF view and keeps CRLF | CB |
| 3 | **A stale refusal that carries the change** | −1 turn (the re-read) whenever a command changed a file the model read | desk keeps its strict rule, which pi-edit-benchmark supports: the loose built-in edit silently lost 21 of 77 staleness cases. omp's mismatch reply shows the current rows so a resend works without a read (`crates/edit/src/modes/hashline/mismatch.rs:101-270`) | CD |
| 4 | **Reads never cut in the middle** | Fewer edits built on text the model never saw, and fewer wasted reads on long files | `m7.md` loses 73,226 characters with no hint (desk measurement). omp ends a budget-limited read at a whole line and prints the selector to read next, "Use path:N- to continue" (`docs/tools/read.md:358`, `coding-agent/src/tools/read.ts:3559-3572`) | CD |
| 5 | **The edit result shows the changed lines** with their new numbers | Indentation and placement slips are caught without a read | omp returns the changed region at its new line numbers and counts those rows as seen (`crates/edit/src/session.rs:383-458`). Claude Code's Edit result also shows a numbered snippet (observed behaviour, not in the docs page cited) | CC |
| 6 | **Code navigation and rename:** `code` (definition, references, hover, symbols, workspace symbols, diagnostics) and `rename_symbol` | Fewer search-and-read turns for "where is X used". One call instead of N edits for a rename. `symbols` gives a long file's outline | Claude Code's LSP tool (read-only), Crush (`lsp_rename`, references), Serena, omp's `lsp` tool. omp checks references against grep (`coding-agent/src/lsp/completeness.ts`). No agent publishes turn savings; the benchmark measures them | CI |
| 7 | **Several edits in one call,** all or none | Fewer calls and tokens on multi-site changes; a file is never half edited | Zed's `edits[]` and Crush's `multiedit` tool. Cline's order-invariant blocks (over 10% relative gain). omp's hashline mode stages the whole batch and writes nothing if any part fails (`crates/edit/src/modes/hashline/patcher.rs:941-1001`); its default sloppy mode applies the parts that match. Claude Code dropped MultiEdit, so the gain is modest | CC |
| 8 | **Lean search output:** sorted, grouped by file, capped per file, never middle-cut, and a plain-text retry for invalid regex | Fewer tokens per search, and no "invalid regex" turns | omp's grep pages (20 files and 10 matches per file, `coding-agent/src/tools/grep.ts:81-102`; 512-byte lines, `coding-agent/src/tools/streaming-output.ts:19`) and its tolerant regex fallback (`docs/natives-text-search-pipeline.md:121-128`) | CE |
| 9 | **Raw speed:** TypeScript fixes first (the post-spawn cleanup, the walk, checkpoints, thread re-reads), then native code where it measurably wins (a persistent sandbox helper, an in-process walk and search) | desk's time per typical turn 3.3 s → ~0.75 s (TypeScript) → ~0.3 s (native), projected. `search` 154 → ~45 → ~6.5 ms; `run_command true` 143 → ~31 → ~8.4 ms; `list_files` 214 → ~50 → ~10 ms | The 2026-12-16 profile and prototypes ("Raw speed: native code") | CF, CK, CL, CM, CN, CO, CP |

### 1. Diagnostics after writes (CG, CH)

**What the model sees.** It is appended to the `edit_file`, `write_file` or `rename_symbol` result:

```
Diagnostics (typescript, 180 ms): 1 new error in src/sum.ts; 2 warnings not shown
  src/sum.ts:41:7 error TS2322: Type 'string' is not assignable to type 'number'.
```

- **Errors only,** with warnings counted in the summary line. **Only new ones:** a per-thread, per-file ledger remembers the errors already shown, keyed by the formatted line with its `path:line:col` prefix dropped, so severity, server, message and code all count (omp `coding-agent/src/lsp/diagnostics-ledger.ts`). If a report for the file's previous version arrived, the line also says "N fixed".
- **Capped:** 10 lines per file and 20 per result, deduplicated and sorted (omp caps at 50, Crush at 10).
- "0 errors in src/sum.ts" is said only when the server reported on this exact version. A server that sent nothing reads "typescript: no report yet", never clean (omp `diagnostics.ts:86-93, 666-676`).
- **Only the files written.** Callers broken by a signature change are found with `code references` or the project's own typecheck. Pulling diagnostics for the whole workspace is too slow to run on every edit.

**Timing.** The edit is written first. Then the package sends the file's full text with a new version, then `didSave`. It waits at most **500 ms** inline (omp `INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS`):

- It pulls `textDocument/diagnostic` where the server supports that. Otherwise it watches pushes. A push carrying the exact document version is accepted at once. A push with no version is accepted once it has stayed unchanged for 250 ms and arrived after the baseline (omp `diagnostics.ts:45, 329-492`).
- **If the wait runs out,** the result says "Diagnostics: typescript is still checking; they will come with your next tool result", and the fetch carries on in the background. It waits up to 12 s for diagnostics, and the whole server pipeline (start, initialize, project load, wait) is cut off at that wait plus 10 s. omp added that bound after a wedged server hung its edit tool (issue #4910; `diagnostics.ts:46-72`).
- **No per-edit wait in a batch.** If later calls in the same assistant turn also write files (`ctx.laterCalls`), the inline wait is skipped. The last write in the turn reports on every file the turn wrote (omp `batch.ts`).
- **Late results** ride on the next tool result in the same thread, of any tool, under "[Diagnostics that arrived after your edit of src/sum.ts]". They are dropped if the file has changed since, or if they are more than 10 minutes old.
  - They **never start a turn by themselves.** omp can start one when idle; desk doesn't, because a reply runs only when the owner or a parent asks for one.
  - They never go into a system message. Diagnostic text quotes workspace files, so it is untrusted and goes only in a `tool_result` (M5a's trust rule).
- **Warm before the edit.** The first `read_file` of a matching file starts its server and opens the document, without waiting for it. A model turn (5 to 30 s) usually covers the cold start, so the edit finds the server warm. omp is lazier: a server starts only on the first `lsp` call or the first edit or write of a matching file, and omp avoids starting servers while a reply streams, because parsing large `initialize` responses costs CPU then (`docs/sdk.md:447-452`). desk accepts that cost at the first read to hide the cold start; CA's `tools` set measures the cold start.

### 2. Edits that land (CB)

`old_text` stays the anchor. It is a content anchor, and desk's whole-file hash already gives the safety a hashline tag gives (see "What desk does not adopt").

- **CRLF.**
  - If every line break in the file is CRLF, desk matches `old_text` (with any CRLF in it turned into LF) against the LF view of the file, applies the edit there, and writes the result back with CRLF throughout.
  - If the file mixes endings, desk matches the raw bytes only. A miss then says "this file mixes CRLF and LF line endings".
  - `read_file` shows lines without the `\r`, and ends a CRLF file with "(CRLF line endings; edit_file keeps them)". A BOM is kept, as today.
- **Pasted line numbers.** The prefix is removed only when that is certain:
  - every non-empty line of `old_text` starts with `N\t`;
  - the numbers are consecutive;
  - the stripped text occurs exactly once, starting at the first number.

  If `new_text` carries prefixes on every non-empty line too, they are removed as well. The result says "Removed read_file line numbers from old_text before matching". This is a verified anchor, not a guess.
- **A miss** shows the closest region, so the model can resend without a read:
  - the window of `old_text`'s length with the most trimmed-line matches, up to 8 numbered lines;
  - a tabs-versus-spaces note when that's the difference;
  - "new_text already appears at line N; the edit may already be applied" when it does.
- **Small cases with their own message:**
  - "src/x.ts is empty; use write_file";
  - an `old_text` equal to `new_text` is refused as a no-op;
  - the third identical refused call in a row says "stop and re-read the file" (adapted from omp's no-op loop guard, which turns the third identical no-op edit in a row into an error, `crates/edit/src/store.rs:33`).
- **Duplicates.** A new optional input, `line`, gives the line where `old_text` starts in read_file's numbering. It picks among several matches. When the match is unique, `line` is ignored, and a mismatch is noted. An ambiguous miss lists the starting line of each match (up to 5) and suggests `line`.
- **No fuzzy matching.** nwyin's whitespace-trim cascade fired 0 times in 134 edits. aider's edit-distance path is dead code behind an early return. omp's ladders need many thresholds and warnings. A near miss is shown, never applied.

### 3. Stale refusals that carry the change (CD)

- `ctx.seen` keeps the text the model last saw, beside the hash, for files up to 256 KB. Each thread keeps at most 16 MB, dropping the oldest text first (omp keeps 4 versions per path, 64 MiB).
- **When an edit or write finds the file changed,** desk compares the kept text with the current text: the common leading lines, the common trailing lines, and the one changed region between them.
  - **If that region is at most 60 lines,** the refusal shows it at the current numbering: "src/a.ts changed since you read it. Lines 40-44 now read: …; the rest is as you saw it". It then records the current hash as seen, because the model now knows the whole file exactly. The model resends without a read.
  - **Otherwise,** or with no kept text (after a restart), the refusal stays as today: "read it again".
- **The edit is still refused.** The model must look at the change before it acts. That is desk's rule, and it is stricter than Claude Code's, which applies an edit to a changed file if `old_string` still matches.

### 4. Reads that never lose their middle (CD)

- `read_file` stops at the last whole line within 24,000 characters, under the 30,000 cap. It ends with "(lines 1-412 of 887; next: offset=413)". The default `limit` stays 2,000 lines; the character budget simply comes first.
- **A line over 2,000 characters** is clipped: "… [18,402 more characters on this line]". An `old_text` the model types inside the clipped part either matches exactly, and so is correct, or is refused. omp needs its seen-line guard only because it anchors on line numbers.
- **The format stays `N\tline`.** It is close to Claude Code's Read output (`cat -n` style: the number, then a tab), and changing it would change the output of every thread at once. Anthropic's text editor tool doesn't fix a format; its docs' example uses `N: line`.

### 5. Edit results and 7. multi-edit (CC)

- **`edits: [{old_text, new_text, replace_all?, line?}]`,** 1 to 50 of them, is accepted instead of the top-level `old_text` and `new_text`.
  - Every edit is matched against the original text, so their order doesn't matter (Cline).
  - Overlapping matches are refused.
  - Any failure writes nothing. The error names the edit by number and gives its reason, and says which others would have applied (aider: "The other N blocks were applied successfully").
  - There is one write and one diff.
- **One call edits one file.** desk doesn't add cross-file atomicity: several files means several calls, each all-or-none, and M3's checkpoints undo a step.
- **The result** gives the changed regions at their new line numbers, with 2 lines of context, in read_file's `N\tline` form, at most 40 lines. For example: "Edited src/a.ts (2 edits):" followed by the lines.

### 6. Code navigation and rename (CI)

```ts
code {
  action: "definition" | "references" | "hover" | "symbols" | "workspace_symbols" | "diagnostics";
  path?: string;     // every action but workspace_symbols
  line?: number;     // 1-based; definition, references, hover
  symbol?: string;   // text on that line, on identifier boundaries; "name#2" for the 2nd occurrence
  query?: string;    // workspace_symbols
}
rename_symbol { path: string, line: number, symbol: string, new_name: string }
```

- **Positions are a line plus a symbol, never a column** (omp `docs/tools/lsp.md:37-50`). Models miscount columns. JavaScript string indexes are UTF-16, which is LSP's default position encoding, so `indexOf` on the line gives the column directly.
  - Leaving out `symbol` where it is needed is an error, never a guess at the first column.
  - A symbol that isn't on the given line is refused, and the refusal shows that line.
- **Output** is grouped like search, as `path:line: text`. References are capped at 100. `symbols` is an indented outline (`12-20 function sum`, at most 300 lines). It doubles as the structural summary of a long file, without tree-sitter. Hover is capped at 2,000 characters. Empty answers say so plainly.
- **References and definitions are checked against `rg`.** A whole-word search for the name, in files with the same extension, through the existing sandboxed `rg`, adds a note listing up to 5 files the server missed: "may be unrelated" (omp `completeness.ts`). This catches a cold or half-loaded index.
- **Waiting for the project.** A query waits until the server's project has loaded: progress ended plus 500 ms of quiet, or 2 s after the first open for servers that report no progress, at most 10 s (omp's rule, `client.ts:897-946`; omp's own ceiling is 15 s, `client.ts:1567`). Otherwise it answers with "typescript is still loading the project; results may be incomplete".
- **Two tools, not one,** because `parallel` is a property of the whole tool:
  - **`code`** is `parallel: true`, `kind: "read"`;
  - **`rename_symbol`** is `parallel: false`, `kind: "edit"`, so M3's checkpoint covers it.
- **How a rename is applied:**
  1. `prepareRename`, then `rename`.
  2. Only text edits are accepted. Resource operations (create, rename or delete a file) are refused.
  3. Every target file must pass `insideWorkspace(write)`, must not be protected, and must be valid UTF-8. A file in `seen` must still match its hash. Once chats.md's claims exist, a file claimed by another chat is refused too.
  4. Every file's new text is computed in memory before the first write. Any refusal writes nothing.
  5. The result lists the files, the count per file and the changed lines (at most 40), plus the `rg` note if the name also appears where the server made no change.
  6. Files already in `seen` get their new hash. Files never read stay unread, so the model must still read them before an `edit_file`.

## Raw speed: native code

The goal is oh-my-pi's speed without dropping desk's sandbox. Every claim here comes from two passes made on 2026-12-16 (see Sources): **the profile** (where desk's time goes) and **the prototypes** (Rust for the slow paths, outputs identical to desk's).

**How far to trust the numbers.**
- Both passes ran on a shared, loaded machine (load average 5 to 18). Absolute numbers, spawn-heavy ones most, are about 1.5 to 3 times a quiet run's. The rankings and ratios held in every pass.
- Where a cell gives two numbers, the first is from the quieter pass.
- *Projected* totals are sums of measured parts, not measured end to end.
- The typical-turn mix is an assumption.
- Nothing was measured on Linux or with the real model.

### Where desk's time goes in a typical turn

The profile's turn: one message, 10 tool steps and an answer (4 `read_file`, 2 `search`, 1 `list_files`, 2 `edit_file`, 1 `run_command`), a desk-sized repo, a 2,000-event thread. desk's own time is about **3.3 s**; at 20,000 events, about 5.7 s.

| Item | ms per turn | Share | Cause |
|---|---:|---:|---|
| Leftover-process scan | 1,908 | 58% | `killLeftovers` runs `ps -A` twice through `spawnSync` after each of 18 sandboxed spawns (2 searches, 1 command, 3 checkpoints × 5 git calls): 106 ms each, with the event loop blocked |
| `sandbox-exec` start and profile compile | 502 | 15% | 18 × 28 ms over a plain spawn |
| Checkpoint git work | 396 | 12% | 3 × 132 ms of git itself |
| Re-reading the whole thread | 235 | 7% | every step re-reads and re-parses the thread, `asks.mayRun` does it again per call, and POST `/messages` does it three times before it answers |
| `list_files` | 214 | 6% | one `realpathSync` per entry |
| rg, sh, `read_file`, `edit_file`, live fan-out | ~55 | 2% | fine |

**Most of this is design, not TypeScript.** TypeScript fixes (CF, CK, CL) are projected to bring the turn to about 0.75 s. Native code then pays in three places, and nowhere else.

### TypeScript is enough for these

| Path | Today | After the fix | Fix | Package |
|---|---|---|---|---|
| Cleanup after a sandboxed command | 66 ms quiet, 106 to 188 ms loaded; blocks the event loop for 120 to 144 ms | 0.6 to 0.9 ms (2.8 ms loaded) | libproc through the `bun:ffi` handle `processes.ts` already opens. Rust measured the same (0.87 against 0.94 ms), so no Rust | CF |
| A sandboxed command, start to close (`true`) | 96 ms quiet, 137 to 272 ms loaded | 31 to 62 ms loaded; what's left is `sandbox-exec` | follows from the cleanup fix | CF |
| `list_files` | 134 to 214 ms (desk's repo); 1.9 to 3.5 s (50k files) | 46 to 57 ms; 260 to 398 ms | no realpath per entry | CF |
| A 2 MB `edit_file` | ~20 ms: reads and hashes the file twice, rebuilds `protectedPaths()` | about half (estimate) | hash once; compute `protectedPaths()` once | CF |
| sha256 for `ctx.seen` | 5.1 ms for 2 MB (`node:crypto`) | Rust's `sha2`: 9.0 ms, slower | keep `node:crypto` | none |
| Checkpoint per writing step | 759 ms (5 sandboxed git calls); 1.34 to 1.54 s loaded | 0.45 to 0.56 s with CF (measured); 40 to 120 ms with fewer git calls (estimate) | 5 git calls become 3; no commit when nothing changed | CF, CK |
| First checkpoint of a 50k-file repo | 150 s sandboxed (104 s plain git), on the model's first edit | off the edit's path | taken in the background when the thread is created | CK |
| Per-step loop overhead | 2.8 / 19 / 212 ms at 0 / 2k / 20k events | prelude 1.6 ms (2k) and 7 to 19 ms (20k) measured with cached events; ~2 to 3 ms per step projected | parsed events kept per thread, updated by the single writer | CL |
| POST `/messages` | 1.4 / 26 / 309 ms, blocking the server | ~1 to 2 ms flat, projected | the reply starts after the handler answers | CL |
| Browser store replay | 12 / 838 ms at 2k / 20k events (quadratic) | 0.15 / 1.2 ms (measured linear version) | push per thread | not this spec |
| A new tab's hello | 35 MB and 0.61 s of blocking work per tab at 20k events | | thread summaries plus the open thread, batched | not this spec |
| Start-up to the first `/api/status` | 175 to 247 ms; the SDK import is ~150 ms | under 60 ms (estimate) | serve first, load the SDK lazily, index `resume()` | not this spec |
| Appends, live fan-out, small reads and edits | 0.1 to 0.2 ms; 0.03 ms per frame; 0.5 and 1.4 ms | | none needed | none |

### Native code, ordered by gain in a typical turn

Gains are counted after the TypeScript fixes, which land first.

| # | Native piece | Replaces | Before (after the TS fixes) | After (measured) | Gain per typical turn | Package |
|---|---|---|---|---|---|---|
| 1 | **Persistent sandbox helper** (macOS) | one `sandbox-exec` per command | 30.6 ms per sandboxed `true` (`sandbox-exec` with desk's profile); `git status` 156 ms today | 8.4 ms; `git status` 22 ms. Measured with a persistent sandboxed `sh` standing in for the helper | ~22 ms per spawn: about −200 to −270 ms over the 9 to 12 spawns left after CK. The profile's projection, over today's 18 spawns: 0.75 → 0.36 s | CM |
| 2 | **In-process walk** for `list_files` | the TS walk, `matchesGlob`, `lstat` | 46 to 57 ms (desk's repo); 260 to 398 ms (50k files) | 9 to 12 ms; 37 to 118 ms | about −40 ms (one listing) | CN |
| 3 | **In-process search** | sandboxed `rg` | ~45 ms on desk's repo after CF, ~22 ms through the helper (both projected). 50k files, capped at 500 matches: 116 ms today | 6.1 to 6.7 ms; 50k capped 7.9 ms, `path: "pkg3"` 11.6 ms (115 today), a capped regex 108 ms (192 today) | about −31 ms with the helper, −78 ms without (two searches) | CO |

Together with the TypeScript fixes: about **0.3 s per typical turn**, projected. What remains is mostly the sandbox and checkpoints, which omp doesn't have.

**Where native code doesn't pay:**
- The process table: TypeScript through `bun:ffi` equals Rust.
- sha256: Rust is slower.
- Re-reading threads, browser replay and start-up are design problems.
- A full scan of a 50k-file repo: 906 ms today, 872 ms native, 843 ms for rg alone. macOS file opens set the floor (about 35 µs per file). Going faster means not reading the files at all, with an mtime-keyed content cache or a trigram index. Neither was prototyped.
- In-process git for checkpoints (gix): not measured; CK comes first.

**Against oh-my-pi.** omp has no OS sandbox (no seatbelt, no landlock). Its walk and grep run in process (`crates/xfs`, napi-rs with an `AbortSignal`, `crates/natives/src/task.rs`), and its process tree comes from libproc (`crates/shell/src/proctree.rs`), never from `ps`. desk adopts those last two ideas and keeps the sandbox, making it cheap rather than dropping it. omp's own per-turn overhead was never measured (desk never runs omp). So raw speed is judged by CA's `tools` and turn benches against the targets in "Done means", not against omp.

### 1. Persistent sandbox helper (CM)

**What it replaces.** Each sandboxed command is a fresh `sandbox-exec`, which compiles desk's 3.4 KB profile (72 `-D` parameters) and applies it every time: 30.6 ms, against 2.7 ms for a plain spawn and 16.9 ms with a trivial profile. The helper is a small Rust program (std only, no crates, about 130 lines; estimate). desk starts it once per policy under `sandbox-exec`, and it starts each command already inside the sandbox.

**The gate.** The 8.4 ms figure comes from a persistent `sh` standing in for the helper. CM commit 1 measures the real helper and **stops unless it runs `true` in at most 12 ms median** on the owner's Mac.

**Design:**
- **macOS only.** On Linux, bwrap gives each command its own pid namespace, which is what ends leftover processes there. One helper would put every command in one namespace. Linux keeps one `bwrap` per command; its cost hasn't been measured.
- **Which spawns use it:** short commands with no stdin and network off. That means `run_command` without network, and `rg` when search falls back to it.
  - Network-on commands and language servers (`serverPolicy`, `stdin: "pipe"`) keep one `sandbox-exec` per spawn.
  - Checkpoint git has its own policy, which can write the hidden shadow store. It gets a helper of its own only after commit 3's task-port test passes. Until then it keeps one `sandbox-exec` per call.
- **One helper per exact policy.** The key is the exact `sandbox-exec` argument list, so a helper is reused only for a byte-identical policy: the same workspace, thread temp folder, readable list, hidden and protected paths, and network off. Two threads never share one.
- **Lifetime.**
  - A helper starts on first use and stops after 5 minutes idle.
  - At most 16 run at once; the idlest stops first.
  - desk's exit handler kills them. A helper also exits when its stdin closes, so it dies with desk.
- **Protocol** on the helper's stdin and stdout: NUL-separated fields, no JSON, so the helper needs no crate.
  - desk sends `run id cwd argv… env…` and `kill id`.
  - The helper answers `started id pid`, `out id bytes`, `err id bytes` and `exit id code signal`.
  - Each command gets `/dev/null` as stdin and its own pipes. The control pipes are close-on-exec, so a command holds only fds 0 to 2.
- **Each command still runs alone.** The helper forks, and the child calls `setsid` and execs, so every command is a session leader, as today. Commands that share a helper share only what they share today: the policy, the user, the workspace and the thread's temp folder.
- **Cleanup stays in desk.** The helper reaps its children and reports `exit`. desk then runs `killLeftovers(sid)` with CF's libproc table, unsandboxed, as today.
- **Stop and timeouts go through the helper.** `kill id` makes the helper signal the command's process group while the child is still unreaped, so its pid can't have been reused. desk then runs `killLeftovers`. desk never signals a pid the helper may have reaped.
- **A command that kills its helper** fails the commands that helper was running ("the sandbox helper exited"), and the next command starts a new helper. The helper holds no more authority than a command, because it runs in the same sandbox under the same policy.
- **A command that stops its helper** (`kill -STOP`, same user, same sandbox) must not hang desk. If the helper doesn't answer `kill id` within 1 s, desk kills the helper with SIGKILL and runs `killLeftovers` for each of its commands' sessions.
- **The binary must be readable inside the sandbox, where DESK_HOME is hidden.**
  - desk copies it to `$TMPDIR/desk-native-<sha256>/desk-sandbox-helper` (folder 0700, file 0500) and checks the hash before every helper start.
  - Before using the folder, desk `lstat`s it: a real folder (not a symlink), owned by desk's user, mode 0700. Otherwise desk deletes it and makes it again.
  - **The folder is a protected path in every profile,** so no sandboxed process can write it. The hash check alone isn't enough: `$TMPDIR` is per-user and 0700 on macOS, but `$TMPDIR` itself is an allowed workspace today (checked: `workspaceProblem` accepts it). A thread with that workspace could replace the helper between desk's hash check and `sandbox-exec`'s exec, and the replacement would then run other threads' commands under their policies.
- **Fails closed.** If the helper is missing, its hash doesn't match, it fails to start, or `DESK_NATIVE=off`, every command gets its own `sandbox-exec`, as today. A command never runs unsandboxed.

**Tests that prove M3's escapes stay closed** (macOS). Each runs twice, through `sandbox-exec` per command and through the helper:
- **M3 P's suite:**
  - a fake-HOME `~/.ssh` file can't be read, nor a symlinked `~/.ssh` through its target;
  - nothing outside the workspace, and nothing protected, can be written;
  - 127.0.0.1 and a unix socket can't be reached;
  - writes to the thread's `TMPDIR` work;
  - leftover processes are killed: a background job, `nohup` and a double fork;
  - G26's environment: no `ANTHROPIC_API_KEY`, no `DESK_` variables, and `TMPDIR` is the thread's own.
- **New for the helper:**
  - a command sees only fds 0 to 2 (`ls /dev/fd`);
  - a command can't write or rename anything in `$TMPDIR/desk-native-*`;
  - a tampered helper copy is refused, and the command runs through `sandbox-exec`;
  - a network-on command never reaches a helper;
  - thread A's command never runs in thread B's helper;
  - a command that runs `kill -9` on its helper fails only that helper's running commands, and the next command works;
  - a command that runs `kill -STOP` on its helper: Stop still ends that helper's commands within 2 s, and the next command gets a new helper;
  - a thread whose workspace is `$TMPDIR` can't write, rename or delete anything in `$TMPDIR/desk-native-*`;
  - Stop ends a command and its double-forked child;
  - after desk is killed with SIGKILL, its helpers are gone within 1 s.
- **Before checkpoint git may use a helper:** a sandboxed command can't get the checkpoint helper's task port (`task_for_pid` from a small test program fails). If that can't be shown, checkpoint git stays on `sandbox-exec`.

### 2 and 3. In-process walk and search (CN, CO)

**What they replace.** `list_files`' TypeScript walk (after CF's fix) and `search`'s sandboxed `rg`. One Rust crate, `native/desk/`, built as a Node-API addon with napi-rs, in three parts:
- `boundary.rs`: the path checks, shared by both;
- `walk.rs`: the listing;
- `search.rs`: the search.

They use ripgrep's own crates (`ignore`, `grep-searcher`, `grep-regex`, `globset`), so matching follows rg:
- the same regex syntax;
- `.gitignore`, `.ignore`, `.rgignore` and `.git/info/exclude`, applied as rg applies them;
- dotfiles skipped;
- at most 200 matches per file, and a stop after 500 in all.

**Measured** (medians in ms; prototype outputs identical to desk's):

| Case | desk today | TS fix only | Native |
|---|---:|---:|---:|
| `list_files` desk repo, `**/*.ts` | 147 | 57 | 11.8 |
| `list_files` desk repo, `*.json` | 134 | 46 | 9.2 |
| `list_files` 50k, `**/*.ts` (capped) | 2,135 | 398 | 118 |
| `list_files` 50k, `pkg1/**/file1*.ts` | 1,897 | 260 | 37 |
| `list_files` 50k, `*.md` (no match) | 2,564 | 314 | 50 |
| `search` desk repo, no match | 108 | | 6.1 |
| `search` desk repo, `export function` | 106 | | 6.7 |
| `search` 50k, `export function` (capped) | 116 | | 7.9 |
| `search` 50k, `path: "pkg3"` | 115 | | 11.6 |
| `search` 50k, regex (capped) | 192 | | 108 |
| `search` 50k, full scan | 906 | | 872 |

- **Threads are capped at 4 on macOS.** Scaling flattens at 4 threads, and 8 or 16 are slower.
- **Off the event loop.** The prototype ran the calls as Node-API `AsyncTask`s on Bun's worker pool: the longest event-loop stall was 8 ms or less, against 1.3 to 1.6 s for a synchronous `bun:ffi` call on a 50k full scan.
- **Not on Bun's shared worker pool.** That pool also serves `node:fs/promises`, and it has one thread per core. A call that never returns holds its thread for good. Measured: 16 stuck searches on this 16-core Mac made every later native call and every `fs.promises.readFile` in the process wait. So:
  - each call runs on a thread the addon starts for it, and settles its Promise through a thread-safe function;
  - at most 4 native calls run at once; the rest wait their turn;
  - a call still running 5 s after Stop or its timeout turns native code off for the rest of the run, and that tool falls back. `desk doctor` says why.
- **Stop is a flag the Rust code checks,** not only an `AbortSignal`. napi-rs's `AbortSignal` cancels a call that hasn't started; one already running finishes regardless. desk passes a shared stop flag. The walk checks it before each entry, and each file is read through a reader that checks it on every read, so Stop ends even a search inside one 10 GB file. (The Node-API prototype never set its flag; the 53 ms cancel was measured with `bun:ffi` and a Worker.)
- **Differences from today:**
  - lines and paths that aren't UTF-8 are shown lossily (today: an empty line, or "(a path that is not UTF-8)");
  - a single binary file named as the root stops at its first NUL;
  - globset has no extglob `!(...)` (0 files against 925), so those patterns go to the TS walk;
  - which 500 matches a capped search returns varies from run to run, as it does today;
  - lines are clipped to 2,000 characters in Rust before they are copied (today rg's output carries whole lines).
- **A `path` inside a dot folder or an ignored folder goes to rg.** The walk starts at the workspace, so that its ignore files apply, and drops dot and ignored folders on the way to the root. rg searches a path it is given, whatever its name. Measured with the prototype: `path: ".hid"` and `path: "ignored"` gave 0 matches natively and 1 with rg. So if the walk never reaches the root, the call runs sandboxed rg.

**Safety design.** In-process search leaves the OS sandbox. Today a bug in rg still can't read `~/.ssh`; in process, a bug in about 100 lines of boundary code (66 in the prototype) could. So the native code applies the sandbox's own rules, by real paths, checked twice, failing closed:
1. **One source for the policy.** The native side receives the workspace and the hidden list from `hiddenPaths()`, the same values the seatbelt profile denies, at both ends. It computes no list of its own.
   - Protected paths are readable inside the sandbox too, and the crate never writes, so they need no extra rule.
2. **The root is checked twice.** TypeScript runs `insideWorkspace` first, as today. The native side then:
   - finds the real path of the workspace and the root, and refuses unless the root is inside the workspace. The comparison is component-wise, and case-insensitive on macOS, which can only refuse more;
   - refuses a workspace that overlaps a hidden path, by its given or its real path;
   - refuses a root that isn't a regular file or a folder, such as a FIFO or a device;
   - refuses a workspace or root under `/proc`, `/sys` or `/dev`, where "files" are views of live processes and devices.
   - **On macOS, "real path" means what Bun and seatbelt see, not `realpath(3)`.** Checked on this Mac: `realpath(3)`, which Rust's `fs::canonicalize` calls, keeps `/System/Volumes/Data/Users/<you>/…` as it is. Bun's `realpathSync` and `fcntl(F_GETPATH)` both give `/Users/<you>/…`, and seatbelt denies by that form too. So the native side opens the path and asks `F_GETPATH`, as Bun does.
3. **No symlink is ever followed.**
   - `follow_links(false)`, with entry types from the directory listing. Only regular files are searched, so every path is a real path.
   - Each file is opened with `O_NOFOLLOW_ANY | O_NONBLOCK`, then checked with `fstat`. On Linux it is `openat2` with `RESOLVE_NO_SYMLINKS` (kernel 5.6 and later), or else `O_NOFOLLOW` plus the `/proc/self/fd` check that `paths.ts` uses. With neither, native code stays off on that machine.
   - **After the open, the file's own path is checked again:** `F_GETPATH` on macOS, `/proc/self/fd` on Linux. It must lie inside the workspace and outside every hidden path. This costs one call per file and catches what string checks miss, such as a firmlink.
   - A folder swapped for a symlink after the walk saw it makes the open fail.
   - **Folders are read by path, which follows a swapped symlink.** The `ignore` crate lists a folder with `read_dir(path)`. In the swap race it can list an outside folder. For `search` no outside name reaches the output, because only files that passed the checked open are reported. `list_files` reports names without opening files, so `walk.rs` reads each folder through a no-follow open of that folder (`O_DIRECTORY` with the flags above, then listing that open folder), not through `ignore`'s walker. It needs none of `ignore`'s ignore-file logic.
   - **Ignore files are opened by path too, following symlinks, and blocking on a FIFO.** Checked with the prototype: a workspace `.ignore` symlinked to an outside file was read, and its lines decided which workspace files were searched; a `.ignore` made with `mkfifo` hung the search for good. rg in the sandbox can't read the first, and it hangs on the second only as a process desk can kill. So, before the walk enters a folder, the native side `lstat`s its `.gitignore`, `.ignore` and `.rgignore`. If one exists and isn't a regular file, the whole call runs sandboxed rg.
   - **What remains, disclosed:** a process left running in the workspace that swaps a folder in a tight loop can still make `ignore` read one outside ignore file. Its lines can only change which workspace files are searched, which tells the model whether a name it guessed is listed there. It can also leave one call stuck on a FIFO, which ends native code for that run as above.
4. **Hidden entries are dropped again** in `filter_entry`, as defense in depth, by path and by inode. Each call stats the hidden paths that exist and skips any entry whose inode (from the directory listing) matches one. That catches a second name for a hidden folder that no string check sees: a firmlink, a bind mount on Linux, or a case variant on a case-insensitive Linux volume. A match on another device only hides more.
5. **Nothing above the workspace is read:** `parents(false)`, `git_global(false)`, no config files. One more case has to be switched off: when a `.git` is a file (a git worktree), the `ignore` crate follows its `gitdir:` line and reads the main repository's `commondir` and `info/exclude`, outside the workspace (checked in `ignore` 0.4.35, `dir.rs`). So `git_exclude` is off when the workspace's `.git` is a file. Sandboxed rg can't read those files either, so the output stays the same. A model can't create a `.git` entry, since it is protected.
6. **It fails closed.**
   - Every failed check refuses, or skips the file. Errors with no match give "search failed", desk's existing rule.
   - **Error text never reaches the model.** Errors carry outside paths and, from `ignore`, lines of ignore files. The tool result gives only how many files were skipped. The text goes to the server log.
   - **Panics are caught in Rust, in every exported call.** napi-rs runs an `AsyncTask`'s work inside an `extern "C"` callback with no `catch_unwind` (checked in napi 3.17.0, `async_work.rs`). Since Rust 1.81, a panic that reaches such a callback aborts the whole process, so each call's body is wrapped in `catch_unwind` itself. The release profile keeps `panic = "unwind"`.
   - **Memory is bounded.** A failed allocation in Rust aborts desk, and `catch_unwind` can't catch it. Measured with the prototype: a 300 MB file with no newline took desk to 570 MB with no match and 890 MB with one, because the whole line was buffered and copied out. So the searcher gets `heap_limit` (16 MB): a longer line skips that file. Shown lines are clipped to 2,000 characters in Rust.
   - Regexes run in linear time with size and DFA limits: `(a+)+$` on a 100 KB line took 6 ms.
   - The prototype proved this once by accident. `O_NOFOLLOW | O_NOFOLLOW_ANY` together is EINVAL on macOS, so its first build refused every file rather than reading any unchecked.
   - **A self-test at load.** The loader makes a symlinked folder in its own temp folder and asks the addon to open a file through it. If the open succeeds, the flag doesn't work on this system, and native code stays off.
   - **A crash doesn't repeat.** A crash in native code (a bug, a signal, a failed allocation) takes desk down, which rg crashing never did. Before each call, desk writes a marker in `DESK_HOME/native/`, and removes it after. If a marker is there at start, native code stays off, and `desk doctor` says which tool was running and how to turn it on again. Otherwise, resuming the thread could run the same search again and crash desk in a loop.
7. **Without the addon** (missing, failed hash, or `DESK_NATIVE=off`), `search` runs sandboxed `rg` and `list_files` the TS walk, as today. It never falls back to an unchecked path.
8. **The crate is a guard rail.** It runs unsandboxed inside desk, so `native/` (sources, `Cargo.lock`, built outputs) joins `GUARD_RAILS`, and the loaded copy lives in hidden `DESK_HOME`. Otherwise a model edit would run unsandboxed after the next build or restart.

**The read set is the sandbox's, apart from the disclosed swap race.** The sandbox lets `rg` read the whole workspace; the native code reads the workspace minus anything reached through a symlink. The exception is item 3's race, where `ignore` may list an outside folder or read one outside ignore file; neither reaches the output except as which workspace files are searched. Hardlinks behave the same in both designs, and a sandboxed command can't create one to a denied file (checked: `ln` gets "Operation not permitted"). A hardlink to a hidden file is also caught by item 4's inode check.

**Two gaps in M3's workspace check, which native code would widen** (both in `src/sandbox/`, so owner-approved, open question 13c). Checked with `workspaceProblem` on this Mac:
- `/System/Volumes/Data` and `/System` are accepted as workspaces. Every home folder is under them by its second name, and `realpath(3)` doesn't map it back. Seatbelt still denies home there, but a native walk would list and read it. `hiddenPaths()` and the home check gain each path's `/System/Volumes/Data` form, so these are refused like `/`.
- `$TMPDIR` and its parents are accepted. `$TMPDIR` holds every thread's temp folder and the helper's folder. These become refused: a workspace may not contain desk's temp folders.

**Tests that prove M3's escapes stay closed.** Each case runs against the TypeScript check and against the native check alone:
- A fake-HOME `~/.ssh` file, through `path: "../../.ssh"`, an absolute path, and a workspace symlink pointing at it, for both `list_files` and `search`: refused, or never listed.
- A symlinked `~/.ssh` reached through its target (a workspace symlink into the dotfiles folder): never entered.
- A root that goes through a symlink to an outside folder, and a symlinked file as the root: refused.
- The renamed-parent escape: a workspace holding a hidden path, one differing from it only in letter case, and a hidden path that is a symlink to the workspace: refused.
- The swap race (P's as-built note): a helper process swaps a workspace folder between a real folder and a symlink to an outside folder while 400 searches run, with 0 outside matches allowed. A deterministic test checks that an open through a symlinked folder fails.
- A FIFO as the root: refused, without hanging.
- A dotfolder and a git-ignored file: never matched, as with rg. A dot folder or an ignored folder named as `path`: searched, through rg.
- **New from the adversarial review:**
  - a workspace of `/System/Volumes/Data` or `/System`, and a root given as `/System/Volumes/Data/Users/<fake home>/.ssh`: refused (macOS);
  - a workspace of `$TMPDIR`: refused;
  - a hidden folder reached by a second name with the same inode (a bind mount in Linux CI): never listed;
  - `list_files` while a folder is swapped for a symlink to an outside folder: no outside name listed. A deterministic test: listing a folder through a path whose last part is a symlink fails;
  - a workspace `.ignore`, `.gitignore` or `.rgignore` that is a symlink to an outside file, or a FIFO: the call runs sandboxed rg, and returns;
  - a worktree workspace (`.git` is a file): the main repository's `info/exclude` is never opened (an open spy);
  - 20 searches at once on a workspace whose `.ignore` is a FIFO, with the pre-check disabled in the test: `fs.promises` calls still finish, and native code turns itself off;
  - a 300 MB file with no newline: desk's memory grows by under 100 MB, and the file is counted as skipped;
  - a test-only export that panics: the call rejects, and desk keeps running;
  - an error naming an outside path never appears in the tool result;
  - the load self-test: with the no-follow flag replaced by 0 in a test build, native code stays off;
  - a marker left in `DESK_HOME/native/`: desk starts with native code off, and `desk doctor` says why.
- The spawn audit, extended: the crate is scanned for `std::process`, `std::net`, sockets, and any call that writes, creates, renames or deletes a file. Any hit fails the test, because the crate only reads.
- A model `write_file` or `edit_file` to `native/…` is refused as protected, and a sandboxed command can't write there.
- A tampered addon copy is refused, and the tools fall back.
- Linux CI runs the same tests on Linux, where the `/proc/self/fd` check has never run.

### How native code ships

| Where | What | How |
|---|---|---|
| `darwin-arm64` and `darwin-x64` binaries | the addon (`desk_native.node`, 2.3 MB measured on x64) and the helper | Embedded with `import … with { type: "file" }`. At start desk reads the bytes, writes the addon to `DESK_HOME/native/<sha256>.node` (hidden from commands) and the helper to `$TMPDIR/desk-native-<sha256>/`, checks both hashes, and loads the addon with `process.dlopen`. |
| `linux-x64` and `linux-arm64` binaries | the addon only | The same, built for glibc 2.28 so it loads on older distributions. If `DESK_HOME` is on a `noexec` mount, the load fails and desk falls back. |
| A checkout (`bun run dev`) | what `bun run native` built | `bun run native` runs `cargo fetch --locked` (which runs no crate code), then `cargo build --release --locked --offline` through `sandboxedSpawn`, with network off and a temp target folder as the only writable path. So a crate's build script can't touch anything else. The script then copies the outputs to `native/dist/<target>/`, which the loader reads with the same copy and hash check. dev.ts never builds Rust itself, and never on a file change. Without a build, desk uses the TypeScript paths, and `desk doctor` says "native: not built; run bun run native". |

- **Why desk extracts the files itself:** Bun's own extraction writes `$TMPDIR/.bun-<uid>-<content hash>` at every start and leaves it behind. On Linux that is a predictable name in a shared `/tmp`.
- **What the hash check proves.** In a release binary, the expected hash is embedded with the bytes, so a changed copy is refused. In a checkout, the hash is taken from `native/dist/` itself, so it proves only that the copy matches. There, the protection is that `native/` is a guard rail no model command or file tool can write.
- **Nothing is preloaded into it.** The addon and the helper link only system libraries: by absolute path on macOS (`libSystem`, `libiconv`), by soname on Linux. Neither has an `RPATH` or `RUNPATH`, so no library path can swap a dependency. CI checks this with `otool -L` and `otool -l`, and with `readelf -d`. The helper starts through `sandbox-exec`, a system binary, so macOS strips `DYLD_*` variables before it runs. On Linux, `LD_PRELOAD` and `LD_LIBRARY_PATH` come only from the shell that started desk, as for every other library desk loads.
- **The build.** `scripts/build.ts` copies each target's outputs to `native/dist/current/` before its `--compile`, and restores the placeholders afterwards. Empty placeholders are committed so the import resolves in a checkout. The loader treats an empty file as "not built".
  - **Committed bytes are never shipped.** A test fails if any committed file under `native/dist/` is non-empty, and `scripts/build.ts` refuses to start if one is. Otherwise a commit could carry a binary nobody can review as a diff.
  - **M7's self-built releases.** M7's `desk build-self` builds from a `git archive`, which holds only the empty placeholders, so a self-built release would silently lose native code. `desk build-self` must therefore:
    - embed the running release's native bytes (their hashes are checked against that release's record) when `native/` is unchanged since its commit;
    - build `native/` inside M7's build sandbox (`--offline --locked`, network off) when it changed. That is a guard-rail change, signed by the owner;
    - otherwise build without native code, and say so on the review card.

    This needs a line in M7's spec; it is listed for the owner (open question 13c).
- **The release workflow.** `.github/workflows/release.yml` gains native jobs:
  - **macOS:** an arm64 runner builds both Darwin targets and runs the Rust and bun tests on arm64.
  - **Linux:** one job builds both addons with `cargo-zigbuild`, using the targets `x86_64-unknown-linux-gnu.2.28` and `aarch64-unknown-linux-gnu.2.28`. A plain build on `ubuntu-24.04` would link against that runner's glibc 2.39 and not load on older systems. A CI step fails if any symbol needs a `GLIBC_` version above 2.28 (`objdump -T`).
  - Test jobs on `ubuntu-24.04` and `ubuntu-24.04-arm` load those exact files and run the Rust and bun tests there. The Linux build was never linked or run in the prototypes: the cross-link failed on the Mac.
  - The existing build job downloads the outputs and runs `scripts/build.ts`.
  - Every action is pinned to a commit SHA (W's rule). cargo-zigbuild and Zig are pinned by version and checksum.
  - **`darwin-x64`:** the owner's Mac is Intel, and the prototypes ran there. Before each release, the owner runs the native tests on it. CI also runs them if an Intel runner is offered, or under Rosetta 2 (`arch -x86_64`) on the arm64 runner. Otherwise the release notes say they ran only on the owner's Mac. The prototype's arm64 build wasn't run.
- **Toolchain.** `native/rust-toolchain.toml` pins Rust 1.94.1, with `rust-version = "1.94"`. The newest `grep-*` releases need 1.96, so `Cargo.lock` holds the previous ones.
- **Notices.** `THIRD-PARTY-NOTICES` (X adds the Bun notice) gains every crate's licence. `scripts/notices.ts` writes it from `cargo metadata` and the crates' licence files, and CI checks it against `Cargo.lock`.
- **Switching it off.** `desk doctor` gains a line, `native: loaded (addon, helper)`, or says which part is off and why. `DESK_NATIVE=off`, read only from the shell that started desk like the other `DESK_` settings, turns all of it off. desk is complete without any of it.
- **Signing.** v0.1 binaries are unsigned. If desk is later signed with the hardened runtime, the addon and the helper must be signed by the same team, or the binary needs `disable-library-validation`.

### Dependencies, for one decision

Every row is new and needs the owner's approval (open question 12). The versions are the ones the prototypes built with.

| What | Version | Licence | Used by |
|---|---|---|---|
| The Rust toolchain (rustup, cargo) | 1.94.1 | MIT OR Apache-2.0 | building CM, CN and CO; not needed to run desk from a checkout |
| `ignore` | 0.4.35 | Unlicense OR MIT | CN, CO |
| `globset` | 0.4.22 | Unlicense OR MIT | CN |
| `grep-searcher`, `grep-regex`, `grep-matcher` | 0.1.17, 0.1.14, 0.1.9 | Unlicense OR MIT | CO |
| `libc` | 0.2.191 | MIT OR Apache-2.0 | CN, CO (open flags, `fstat`) |
| `napi`, `napi-derive`, `napi-build` (with `napi-sys`) | 3.17, 3.8, 2.7 (3.4) | MIT | CN, CO |
| Transitive crates | | `libloading` ISC; `ctor` and `convert_case` MIT/Apache-2.0; `regex*`, `memchr`, `aho-corasick`, `walkdir` and `same-file` Unlicense/MIT or MIT/Apache-2.0; `encoding_rs` adds BSD-3-Clause; `unicode-ident` adds Unicode-3.0. All are permissive and fit Apache-2.0; all need notices | CN, CO |
| The helper | | no crate: Rust std plus hand-declared `setsid` and `kill` | CM |
| `cargo-zigbuild` and Zig (CI only) | | MIT | building both Linux addons for glibc 2.28; a plain build on `ubuntu-24.04` links against glibc 2.39 |

Not needed: `serde` and `serde_json` (the `bun:ffi` prototype's glue; napi-rs passes objects directly) and `sha2` (slower than `node:crypto`).

## How each change fits desk's rules

| Rule | How this spec keeps it |
|---|---|
| **Tools pinned at `thread.created`** | `code` and `rename_symbol` are new tools. They are pinned only in threads created while the package is on **and** a server is detected for the workspace, so a thread never pays tokens for tools that would only fail. Their description names the detected languages, built once at creation (M5a's `describe`). `edit_file` and `search` gain optional inputs (`edits`, `line`; `context`, `files_only`, `ignore_case`), and their new descriptions reach new threads only. **Each new schema is a superset:** the implementation accepts every input an old thread's pinned schema allows, so old threads keep working. Output changes (diagnostics, snippets, grouping, hints) apply to every thread, because outputs are appended and nothing earlier changes. No `defer_loading`, and no `tools.changed`. |
| **The sandbox** | A language server is a model-influenced process: the model can write a `build.rs`, a tsconfig plugin or an ESLint config that the server then runs. So every server runs through `sandboxedSpawn` with a new **`serverPolicy(workspace, serverTmp)`**: the workspace **read-only** (it goes in `readable`), writable only its own `$TMPDIR/desk-lsp-<sha1 of workspace>-<server>`, network off, and the hidden and protected paths of `defaultPolicy`. Servers that want to write get redirected by their definition's environment: `CARGO_TARGET_DIR` and `GOCACHE` point at `serverTmp`, and Go also gets `GOFLAGS=-mod=readonly` and `GOPROXY=off`, so it never tries to rewrite `go.mod` in the read-only workspace or download modules. `sandboxedSpawn` gains `stdin: "pipe"`. Both are changes in `src/sandbox/`, a protected guard-rail folder (M3, rule 3), so the owner makes or approves them; once M7's AO exists, that approval is signed. |
| **Permissions (M3 `decide`)** | M3's built-in rows end in `*` = ask, and allow only the listed tools. Without new rows, every `code` and `rename_symbol` call would ask the owner. CI adds two built-in rows: `code` allow, `rename_symbol` allow (the write checks keep it inside the workspace and off protected files, like `edit_file`). The rows live in `src/permissions/`, also a guard rail, so they go with the sandbox changes for the owner's approval (open question 3). |
| **Installing servers without network** | desk never installs or downloads a server. It **detects** one, in this order: a root marker at the workspace root, then the binary in the workspace's `node_modules/.bin` or `.venv/bin`, then `PATH`. A binary under home that the sandbox can't read is reported as "found but outside the sandbox's readable folders; add it to DESK_READABLE". Settings shows the install command for each missing server, and the owner runs it. A workspace-local binary runs in any workspace, because it runs under the same sandbox `run_command` would give it. **Workspace config is never read:** server definitions come from desk and `~/.desk/lsp.json` only, so an untrusted repo can't choose a binary or its arguments (omp makes this opt-out, `lsp.projectConfig`; desk makes it the only way). |
| **Packages over core** | `src/lsp/` is one package: the client, the server definitions, the diagnostics hook, the `code` and `rename_symbol` tools, and a setup step. It's registered through three lists: tools, file hooks and thread setup. The core gains only the file-hooks seam (a list in `src/tools/hooks.ts` that `edit_file`, `write_file` and `read_file` call, plus `takeLate` in `runTool`) and `ctx.laterCalls`. With the package removed from its lists, every other test passes (CH commit 1 proves it). |
| **No new dependency** | None for CA to CL. CM needs the Rust toolchain; CN and CO need the crates listed in "Dependencies, for one decision". One decision for all of them, open question 12. |
| **Bun-only APIs in allowed folders** | Spawning stays in `src/sandbox/`. `src/lsp/` uses `node:` streams and `node:fs`. Binary detection walks `PATH` with `node:fs` instead of `Bun.which`. `bun:ffi` (CF's process table) stays in `src/sandbox/processes.ts`, where it already lives. The native loader (`src/sandbox/native.ts`) and the helper client (`src/sandbox/helper.ts`) live in `src/sandbox/` too. |
| **Native code** | Rust lives in `native/` and is a guard rail, because it runs unsandboxed inside desk or holds the sandbox. Each piece is optional: with nothing built, or `DESK_NATIVE=off`, desk runs today's sandboxed paths, and every test except the native ones passes. Rust counts as code toward the 150-line commit cap, and no Rust file goes over 500 lines. In-process search changes M3 rule 2, the helper changes how commands enter the sandbox, and M3's workspace check gains two refusals. All three are guard-rail changes, made or approved by the owner (open question 13). |
| **Readable code, 500-line files, 150-line commits** | Packages are planned below commit by commit. omp's LSP subsystem is about 12k lines of TypeScript, and its edit engine about 26k lines of Rust (16k in its edit modes alone). desk takes the few hundred lines' worth of ideas that carry the gain. |

## Language servers, in detail (CG)

- **Built-in definitions** (each: command, args, extensions, root markers, environment, linter or not):

  | Language | Server | Root markers | Note |
  |---|---|---|---|
  | TypeScript / JavaScript | `tsc --lsp --stdio` when the resolved `typescript` is 7 or newer, else `typescript-language-server --stdio` | `tsconfig.json`, `jsconfig.json`, `package.json` | omp `defaults.json:69-74`. desk's own repo already has `typescript@7.0.2` in `node_modules`, so desk can check itself with nothing installed. That `--lsp` works with this exact build is checked in CG commit 2. |
  | Python | `basedpyright-langserver --stdio`, else `pyright-langserver --stdio` | `pyproject.toml`, `setup.py`, `requirements.txt` | A `.venv` with `pyvenv.cfg` sets `VIRTUAL_ENV` and puts its `bin` first, as omp does. |
  | Rust | `rust-analyzer` | `Cargo.toml` | `checkOnSave: false` (as in omp's `defaults.json`) and `CARGO_TARGET_DIR` in `serverTmp`. Unchecked risk: rust-analyzer runs `cargo metadata`, which may want to write a missing or stale `Cargo.lock` into the read-only workspace; CG commit 2 tests that case. |
  | Go | `gopls` | `go.mod` | `~/go` isn't readable by default; Settings says to add it to `DESK_READABLE`. |
  | C / C++ | `clangd` | `compile_commands.json`, `.clangd` | |

  `~/.desk/lsp.json` adds servers, changes fields (an object field is replaced whole) or disables one with `disabled: true`. One TypeScript server per workspace.
- **Lifecycle** (omp's rules, made smaller):
  - **Clients and start-up.**
    - One client per (workspace real path, server id), shared by the threads in that workspace. desk writes to disk before it syncs, so the server's view is the disk, and no thread's state leaks into another's.
    - Started lazily, on the first read or write of a matching file, or the first `code` call.
    - Concurrent callers share one `initialize`. The client is used only after `initialized`.
  - **Failure.**
    - A crashed server is dropped, and its pending requests fail with the exit code and the tail of its stderr. The next use starts a fresh one.
    - A failed start is remembered for 3 minutes, so a broken server doesn't respawn on every edit.
  - **Limits and shutdown.**
    - At most 4 servers run at once; the one idle longest stops first.
    - A server idle for 10 minutes stops (omp: 15). A document idle for 5 minutes gets `didClose`.
    - Shutdown sends `shutdown` (5 s), then `exit` (1 s), then kills. desk's existing exit handler kills whatever is left.
- **Sync.** desk sends the full text with an increasing version. It doesn't send incremental edits: the text is already in memory, and full sync is what omp does (`client.ts:2359-2413`). Before a `code` query, any open document whose size or mtime changed on disk (say, through `run_command`) is re-sent.
- **The protocol module** is about 120 lines: `Content-Length` framing, ids, notifications, timeouts (10 s), and answers to the few requests servers send to the client (`workspace/configuration`, `window/workDoneProgress/create`, `client/registerCapability`). Types are written by hand for the fields desk uses. No `vscode-jsonrpc`.
- **Settings** gets a "Code intelligence" section:
  - an on/off switch (default on);
  - each server, shown as found (with its path and version), missing (with the install command) or outside the readable folders (with the fix);
  - each server's state (running, idle, failed with stderr tail) and a restart button.

## Dependencies and binaries

| What | New? | Why |
|---|---|---|
| npm packages | **None** | The LSP framing, the line diff for stale refusals and the bench verifier are small enough to write. Not proposed: `vscode-jsonrpc`/`vscode-languageserver-protocol` (convenient, but needs approval), `prettier` (omp's verifier uses it; desk normalises instead), `web-tree-sitter` and grammars (see open questions), and xxhash. |
| `rg` | No (optional system binary already) | Search, and the references cross-check. |
| Language servers (`tsc` 7, `typescript-language-server`, `pyright`/`basedpyright`, `rust-analyzer`, `gopls`, `clangd`) | Optional, owner-installed, never downloaded | Diagnostics and navigation. Without them desk works exactly as today. `typescript@7` is already a devDependency of desk. |
| libproc (macOS) through `bun:ffi` | No: `bun:ffi` is already used in `src/sandbox/processes.ts` | CF replaces the `ps -A` spawn with `proc_listallpids` and `proc_pidinfo`'s short form. Linux needs no scan. |
| Rust toolchain and crates | **Yes**, owner's approval (open question 12) | CM's helper (no crate), CN's walk and CO's search (ripgrep's crates, `libc`, napi-rs). Listed in "Dependencies, for one decision". |
| omp benchmark fixtures (data) | Copied data, MIT | 40 of omp's 106 TypeScript edit tasks. Their notice goes in `bench/edit/fixtures/omp/LICENSE`: omp's MIT text, plus pi-mono's MIT text (today "Copyright (c) 2026 Earendil Inc."), because omp's generator builds the fixtures from a clone of `badlogic/pi-mono` (`typescript-edit-benchmark/src/generate.ts:52`). |

## The benchmark (CA)

It is built first, so the baseline is measured before anything changes. It borrows omp's approach (`packages/typescript-edit-benchmark`, `packages/metaharness/adapters/edit/runner.ts`, both MIT):
- tasks as `input/`, `expected/`, `prompt.md` and `metadata.json`;
- verification by comparing files;
- a retry that shows the model the expected-versus-actual diff;
- best-of-N and one-shot success;
- edit-call success rate and failure categories.

### Task sets

- **`omp-edit`:** 40 tasks sampled across omp's categories (structural, composite multi-edit, identifier multi-edit, duplicate-line, single mutations). Each prompt names the exact change, so this set isolates the edit tool: success, edit-call success, output tokens.
- **`desk-agentic`:** 12 tasks desk writes, which measure turns and time:
  1. fix a type error (a TS project with `typescript@7` in `node_modules`);
  2. rename a function used in 3 files;
  3. add a parameter and update its callers;
  4. edit a CRLF file;
  5. edit a file after a command changed it;
  6. edit near the end of a 900-line file;
  7. edit one of two identical blocks;
  8. make five changes in one file;
  9. find-then-edit in a 2,000-file tree;
  10. a Python edit with no server installed;
  11. a JSON config edit;
  12. a Markdown table edit.
- **`tools`:** no model. Each is the median and p90 of 30 runs:
  - `read_file` (300 lines);
  - `edit_file` (200 lines);
  - `search` (desk repo);
  - `list_files '**/*.ts'`;
  - `run_command 'echo hi'`;
  - a bare sandboxed spawn;
  - diagnostics on a warm `tsc --lsp` after a one-line edit;
  - a cold start to the first diagnostics;
  - the profile's typical turn (`bench/turn.ts`): a scripted instant model, 10 steps (4 `read_file`, 2 `search`, 1 `list_files`, 2 `edit_file`, 1 `run_command`), at 2,000 and 20,000 events, reporting desk's own time with the model excluded and the longest event-loop stall;
  - POST `/messages` at 20,000 events.

### Two modes

- **Fake model** (offline, deterministic). Each task carries a script for `createFakeLlm`. The script is a function of the request, so turn 2 can react to turn 1's tool result. Besides the ideal path, each task has "mistake" scripts: line numbers pasted in, CRLF, a stale file, an ambiguous match, an overlapping multi-edit. The second turn follows the refusal's hint mechanically. This measures desk's mechanics: do refusals lead to a one-turn recovery, how many characters reach the model (a stand-in for tokens), and how long desk's own path takes. Three tasks run inside `bun test` as a smoke test, so the harness can't rot.
- **Real model** (manual, with the owner's credentials):
  - `bun bench/edit/run.ts --model <id> --tasks omp-edit|desk-agentic|all --runs 3`.
  - Each run gets a fresh temp workspace and a temp `DESK_HOME`, and runs in process through the same `createReplies` the tests use. `--variant` names a tool configuration, for example `no-lsp`.
  - **Token budget:** 3,000,000 tokens per run by default. When it is spent the run stops, and the report says so.
- **Verification without Prettier:**
  1. normalise endings to LF, strip trailing whitespace and collapse runs of blank lines, then compare exactly;
  2. a result that matches only once all whitespace is removed is reported as "format-only difference" and doesn't count as a success.

### Metrics, all read from the event log

The event log is the truth, so every number is a pure function of a task's events.

| Metric | How |
|---|---|
| Task success | One-shot (first attempt), best-of-3, and flaky tasks |
| Turns per task | Count of `msg.assistant`; median and p90 |
| Tool calls | By name; calls before the first edit (exploration) |
| Edit-call success rate | `edit_file` and `rename_symbol` `tool.ended` with status `completed`, over all calls |
| Failure categories | Mapped from the fixed first sentence of each refusal: `not_found`, `ambiguous`, `stale`, `unread`, `mixed_endings`, `no_op`, `overlap`, `invalid_input`. Autocorrects (prefix removed, `line` used) are counted separately. CB pins those sentences with tests |
| Tokens | Sums of input, output, cache read and cache write. Also "billed input" = input + 1.25 × cache write + r × cache read, where r is the model's cache-read price from M5a's prompt-caching notes (0.1 for most models, 0.05 on Opus 5.5 and Sonnet 5.5) |
| Wall time | From `execution.started` to `execution.ended`. Tool time is the sum of `tool.ended.ms`. Model time is wall time minus tool time |
| Diagnostics | Inline hits, late deliveries, late results dropped |

Results go to `bench/results/<date>-<commit>-<model>-<variant>.json`, with a Markdown summary. The owner commits the ones worth keeping. **The baseline run on the owner's default model and on Haiku 5.5 happens before wave 1 merges.** Weak models show the biggest format effects in every published benchmark.

### Comparing with oh-my-pi

- **omp checks in no result data.** Its published numbers (README and blog) are for the old per-line hashline, mostly on weak models. That format is gone (hashline now uses one tag per file), and omp switched its default to `sloppy` find/replace in 19.5.0, on 2026-12-11 (`coding-agent/CHANGELOG.md:292, 320`). Those numbers are context, not a target.
- **A fair comparison runs both agents on the same 40 `omp-edit` tasks with the same model.** omp's own runner does that on its side. This spec never runs omp. If the owner wants the comparison, the owner runs omp's runner on their machine and enters its numbers in `bench/results/omp-<date>.md`. The harness then prints both side by side.
- **"As fast as oh-my-pi" means,** on the same model:
  - one-shot success and edit-call success at least omp's, within the noise;
  - median turns per task no more than omp's;
  - output tokens and wall time per task at most 1.1 times omp's.
- **Noise.** 40 tasks × 3 runs at a success rate near 85% gives roughly ±7 points (95%). Smaller differences are reported as "no measurable difference".

## Types and seams (`src/types.ts`)

- `ToolCtx.seen` becomes `Map<string, Seen>`, with `Seen = {hash: string; text?: string}` (CD).
- `ToolCtx.laterCalls: string[]`: the names of the calls after this one in the same assistant turn, set by reply.ts (CH).
- `FileHook = {name: string; afterRead?(ctx, path): void; afterWrite?(ctx, change: {path; before; after}): Promise<string | undefined>; takeLate?(ctx): string | undefined}`.
  - They are registered in `fileHooks` in `src/tools/hooks.ts`.
  - `read_file` calls `afterRead` without waiting.
  - `edit_file`, `write_file` and `rename_symbol` append what `afterWrite` returns to their output.
  - `runTool` appends `takeLate` to any tool's output before capping.
  - A hook that throws is reported once in the server log and skipped; the edit still succeeds.
- `ToolDisplay`:
  - `diff` gains `diagnostics?: string[]`;
  - new `{type: "locations"; items: {path: string; line: number; text: string}[]}`;
  - new `{type: "rename"; files: {path: string; before: string; after: string}[]}`.
- `sandboxedSpawn` options gain `stdin?: "pipe"`, and `serverPolicy(workspace, serverTmp)` is new (both in `src/sandbox/`, owner-approved).
- `sandboxedSpawn` keeps its signature and return shape when CM routes a spawn through the helper, so its callers don't change.
- `src/sandbox/native.ts` exports `nativeWalk` and `nativeSearch`. Each is `undefined` when the addon isn't loaded, and the tools then take today's path. Both take the workspace and `hiddenPaths()` from the caller and return a Promise, with an `AbortSignal` for Stop.
- **No new event types.** Diagnostics and late results live inside `tool.ended.output`, written by the single writer.

## Packages

The rules are the same as every milestone:
- at most 150 lines of code and 150 of tests per commit;
- shared types change only by report;
- tests and typecheck pass before every commit;
- no network in tests;
- report what you decided yourself.

Tests that start a language server use a fake server: a 60-line script that speaks LSP over stdio, under `test/lsp/`. The real-server tests are skipped when `tsc` 7 isn't present.

### CA: the benchmark harness (3 commits, wave 0)

- **Commit 1: runner and metrics.** `bench/edit/run.ts` (CLI and temp workspace and home), `bench/edit/thread.ts` (runs one task through `createReplies`), `bench/edit/metrics.ts` (everything in the metrics table, from events) and `bench/edit/verify.ts`.
  - Tests: metrics from a hand-built event log; normalisation (CRLF, trailing spaces, blank runs); "format-only difference".
- **Commit 2: real-model mode and fixtures.** Retries with the diff, best-of-N, the token budget, variants, the JSON and Markdown reports, the 40 copied fixtures (data, outside the line count) and their `LICENSE`.
  - Tests: the budget stops a fake run at the limit; a failed attempt's retry prompt contains the diff.
- **Commit 3: `desk-agentic` tasks, fake scripts, `bench/tools.ts` and `bench/turn.ts`.** The 12 tasks with ideal and mistake scripts, the tool microbench and the typical-turn bench.
  - Tests: the three-task smoke run passes in `bun test`.
- **Before wave 1:** baseline runs on the real model, committed to `bench/results/`.

### CB: edits that land (2 commits, wave 1)

- **Commit 1: line endings, prefixes and small cases.** The CRLF LF view and write-back; mixed endings; `read_file` without `\r`, plus its note; verified prefix removal; empty file; no-op; the third identical refusal.
  - Tests: a multi-line edit on a CRLF file keeps every CRLF; a mixed file refuses with its sentence; prefixed `old_text` at the right numbers applies with the note, and at the wrong numbers is refused; a prefixed `new_text` is stripped only alongside `old_text`; a file holding TSV data whose lines start with digits and a tab is never stripped wrongly.
- **Commit 2: misses and duplicates.** The closest-region window, the tabs-versus-spaces note, "already applies at line N", the `line` input, and the match-line list on ambiguity.
  - Tests: each refusal's first sentence (pinned for the bench); `line` picks the second of two blocks; a wrong `line` on a unique match applies with a note; old-thread input without `line` still works.

### CC: multi-edit and edit results (2 commits, wave 2)

- **Commit 1: `edits[]`.** Matching against the original, overlap refusal, all-or-none, edit numbers in errors, one write and one diff.
  - Tests: three edits given out of order apply; an overlap writes nothing; edit 2 missing writes nothing and names edit 2; `edits` together with `old_text` is invalid input; CB's prefix and CRLF rules apply to each edit.
- **Commit 2: results that show the change.** Changed regions at new numbers with 2 lines of context, 40 lines at most, long lines clipped.
  - Tests: the snippet's numbers match a fresh `read_file`; a `replace_all` touching 30 places is capped with "(… 26 more changes)".

### CD: reads and stale refusals (2 commits, wave 1)

- **Commit 1: `read_file` shaping.** The 24,000-character whole-line budget and its `next: offset=` hint, and clipping of lines over 2,000 characters.
  - Tests: an 887-line file never shows "characters cut from the middle"; reading on with the hint gets every line exactly once; a 50 KB single line is clipped with its count.
- **Commit 2: `seen` keeps text.** The `Seen` type, the 256 KB and 16 MB limits, the single changed region, the 60-line rule, and recording the new hash after a full reveal. Applies to `edit_file` and `write_file`.
  - Tests: after `echo x >> f`, the refusal shows the new last line, and the next edit succeeds with no read; a change over 60 lines still says "read it again"; past the 16 MB limit the oldest text is dropped and the refusal falls back.

### CE: lean search (2 commits, wave 1)

- **Commit 1: shape.** Sort by path then line; group by file; 20 matches per file with "(+N more in this file)"; a 20,000-character budget that ends at a whole group with "N more matches in M files; narrow the pattern, path or glob"; the plain-text retry (`--fixed-strings`) when rg reports a regex error, saying so in the first line. The fallback scanner gets the same shape.
  - Tests: the order is stable across runs; `foo(` finds `foo(` with the note; a 5,000-match pattern stays under the budget with no middle cut.
- **Commit 2: options.** `context` (0 to 3 lines), `files_only` (paths with counts) and `ignore_case`, passed to rg as fixed arguments after validation, never as model text.
  - Tests: each option; `pattern: "--files"` is still searched for as text.

### CF: spawn and walk speed (3 commits, wave 1; guard rails, owner-approved; TypeScript only)

- **Commit 1: the process table without `ps`** (about 40 lines; the prototype's table is 26).
  - **On macOS:** `proc_listallpids`, then `proc_pidinfo(PROC_PIDT_SHORTBSDINFO)` for each pid's parent and status, plus `getsid`. All of it goes through the `bun:ffi` handle `processes.ts` already opens, with struct offsets taken from the SDK headers.
  - **The short form matters:** the full `PROC_PIDTBSDINFO` can't read other users' processes, and returned 550 rows where `ps` returned 846. The short form returned 806 against 805.
  - **`killAll([])` returns at once.** Today it still runs `ps` once even when there is nothing to kill.
  - **On Linux there is no scan at all,** because bwrap's pid namespace already ends everything. Today `killAll([])` runs `ps` once per command there for nothing.
  - Tests: the table equals `ps -A`'s pid and parent-pid pairs on this machine (the one place `ps` is still spawned, in a test); every existing leftover-process test still passes; no `ps` runs on Linux.
  - Measured (prototype): cleanup 66 → 0.9 ms quiet, 188 → 2.8 ms loaded; a sandboxed `true`, start to close, 195–272 → 46–62 ms loaded; a checkpoint 1.34–1.54 → 0.45–0.56 s. Target: a bare `sandboxedSpawn` under 30 ms on a quiet machine.
- **Commit 2: `walkFiles` without a realpath per entry.** The root's real path is computed once. Symlinks are never followed, so a child's real path is its parent's real path plus its name. Hidden paths are then checked by real-path prefix. `shown()` realpaths the workspace once per search, not once per match line.
  - Tests: every hidden-path test; a hidden folder reached through a symlinked workspace root is still skipped.
  - Measured (prototype): 147 → 57 ms on desk's tree, 2,135 → 398 ms on 50k files. Target: under 60 ms on desk's tree.
  - `paths.ts` counts as enforcement code under M7, so this commit is reviewed as such.
  - **Known gap, today and after this commit:** folders are listed by path, so a folder swapped for a symlink mid-walk can list outside names ("Raw speed", safety item 3). CN's native walk closes it; the TS walk stays the fallback with the gap.
- **Commit 3: small wins.** `protectedPaths()` is computed once at start, since its inputs are fixed then; `hiddenPaths()` stays per call, because `~/.desk*` entries can appear later. `edit_file` reads and hashes a file once.
  - Tests: every protected-path test still passes; a 2 MB edit reads and hashes the file once (a spy).

### CG: language-server client (4 commits, wave 2)

- **Commit 1: the sandbox seam** (owner-approved). `stdin: "pipe"` in `sandboxedSpawn`, and `serverPolicy`.
  - Tests (macOS): a server process can read the workspace but not write it; it can write its `serverTmp`; it can't read a fake-HOME `~/.ssh`; it can't open a socket; it is killed at desk exit; the spawn-audit test.
- **Commit 2: `src/lsp/rpc.ts` and `src/lsp/servers.ts`.** Framing, requests, notifications, timeouts and answers to server requests; the built-in definitions, `~/.desk/lsp.json`, and detection (markers, local bins, `PATH`, sandbox-readable).
  - Tests: split and joined frames parse; a request times out; exit rejects pending requests with the stderr tail; detection picks `tsc` 7 over `typescript-language-server`; workspace `.desk/lsp.json` or `lsp.json` files are ignored; `tsc --lsp --stdio` from desk's own `node_modules` answers `initialize` (skipped if absent).
- **Commit 3: `src/lsp/clients.ts`.** One client per identity; shared `initialize`; full-text sync with versions; progress and project-loaded detection; crash drop; failed-start memory; idle stop and close; the limit of 4; shutdown.
  - Tests (fake server): two callers share one `initialize`; a crash fails pending calls and the next call respawns; a server that fails `initialize` isn't respawned for 3 minutes (with an injected clock); the 5th server stops the idlest.
- **Commit 4: setup and settings.** The thread-setup step that pins `code` and `rename_symbol` when a server is detected; `GET /api/lsp?workspace=`; `POST /api/lsp/restart`.
  - Tests: a workspace with `tsconfig.json` and `tsc` 7 pins both tools; one with no server pins neither; with the package off, neither is pinned.

### CH: diagnostics after writes (3 commits, wave 3)

- **Commit 1: the core seam.** `src/tools/hooks.ts` (`fileHooks`); the calls in `read_file`, `edit_file` and `write_file`; `takeLate` in `runTool`; `ctx.laterCalls` in reply.ts.
  - Tests: with an empty hook list, every tool's output is byte-identical to before; a throwing hook doesn't fail the edit; `laterCalls` lists the later calls of the turn.
- **Commit 2: `src/lsp/diagnostics.ts`.** Sync, `didSave`, pull or push with exact version, the 250 ms rule, the 500 ms inline race, the 12 s budget plus 10 s cap, skipping the wait when `laterCalls` has another write, the last write reporting every file, the ledger, and the format.
  - Tests (fake server): an error published for the exact version appears inline; an unversioned publish is accepted only after 250 ms unchanged; an error already shown isn't repeated; "N fixed" appears after a fix; a silent server gives "no report yet"; three edits in one turn wait only once; a server that never answers doesn't hold the edit past 500 ms.
- **Commit 3: late delivery.** A per-thread queue with the file version, dropping stale and 10-minute-old results, and attaching to the next tool result.
  - Tests: a slow server's error arrives on the next `read_file` result; it is dropped if the file was edited again; no execution starts when a late result arrives while the thread is idle; the prefix property holds across a late result.

### CI: code tools (3 commits, wave 3)

- **Commit 1: `code`.** The six actions; position by line and symbol; the outline format; the project-load wait; caps; `describe` (or fixed text).
  - Tests (fake server): `symbol: "sum#2"` sends the second occurrence's column; a symbol missing from the line is refused with that line; `symbols` nests by range; an empty answer says so.
- **Commit 2: checks and real-server tests.** The `rg` cross-check, and re-sending changed open documents before a query.
  - Tests: a reference the server missed is listed with "may be unrelated"; a file changed by `run_command` is re-sent before `definition`; against `tsc` 7, definition and references in a three-file fixture are correct (skipped if absent).
- **Commit 3: `rename_symbol`.** The checks, the in-memory apply in UTF-16 positions, refusals, the result format, `seen` updates and `afterWrite`. The two built-in permission rows for `code` and `rename_symbol` (owner-approved).
  - Tests: a rename across three files writes all three; a protected target writes nothing; a stale seen file writes nothing; a resource operation is refused; the `rg` note lists a string mention the server didn't change.

### CJ: UI and golden paths (2 commits, wave 4; contributes to the slot registry)

- **Commit 1: tool cards.** The edit card shows diagnostics lines under the diff; the `code` card lists locations as text (never HTML); the rename card lists files with expandable diffs.
- **Commit 2: Settings, "Code intelligence".** The switch, servers with found, missing or unreachable and their fixes, state, stderr tail and restart. Adds G73 to G88 to `docs/uat/golden-path.md`.
- **Tests:** the card renders diagnostics as text; the restart button posts; a missing server shows its install command.

### CK: cheaper checkpoints (2 commits, wave 1; TypeScript only)

- **Commit 1: 5 git calls become 3.**
  - The two `ls-files` calls become one, `ls-files -t --modified --others --exclude-standard -z`; its tags tell the two lists apart.
  - `commit` runs without `--allow-empty`. When nothing changed it makes no commit, and the last checkpoint id is returned. That id is kept in memory per workspace, a cache that may vanish; on a miss it is read from the repo.
  - The new id is read from the shadow repo's ref file instead of through `rev-parse`. `gc.auto=0` is added to the fixed `-c` flags, so refs stay loose.
  - Tests: R's tests unchanged; an unchanged workspace makes no new commit and returns the previous id; a snapshot makes 3 git calls (a spawn spy).
  - Measured basis: 759 ms per writing step today, of which 132 ms is git itself; 0.45 to 0.56 s with CF alone. With CK, 40 to 120 ms is an estimate, measured by CA's turn bench.
- **Commit 2: the first snapshot off the model's first edit.** When a thread is created, its workspace's first snapshot starts in the background, warming the shadow repo's index and objects, so the first real checkpoint is incremental. A step that needs a checkpoint while it's still running waits for it, then snapshots once.
  - Tests: a thread's first writing step finds the shadow repo warm (a spy); a step during a running first snapshot waits and snapshots once.
  - Measured basis: the first snapshot of a 50k-file repo took 150 s sandboxed (104 s with plain git), on the model's first edit.

### CL: invariant 5 restored (2 commits, wave 1; TypeScript only)

- **Commit 1: parsed events per thread, in memory.**
  - The single writer appends to the thread's array after each commit. `event.redacted` drops that thread's array, and the next read rebuilds it from the log. It is a projection that may vanish, so invariant 1 holds.
  - `step()` reads it once and computes `conversationOrder` once. `asks.mayRun` receives the events instead of re-reading them. `permissions.json` is re-read only when its mtime changes.
  - Tests: for scripted threads with a redaction, a queued message that moves to the end of its execution, replies placed after their parent and a rewind, every request built from the cache is byte-identical to one built from a fresh read of the log; readers never mutate the cached array (frozen in tests).
  - Measured basis: 19 ms per step at 2k events and 212 ms at 20k; with cached events the prelude took 1.6 ms (2k) and 7 to 19 ms (20k). 73% of loop CPU was reading the thread.
- **Commit 2: POST `/messages` answers first.** `replies.start` runs after the handler has answered (`setTimeout(0)`), and `needsReply` and the other end-of-reply checks read the cache.
  - Tests: during the POST, the store's whole-thread read runs 0 times (a spy) and the reply still starts; two POSTs in a burst start one reply (invariant 4 unchanged).
  - Measured basis: 1.4, 26 and 309 ms at 0, 2k and 20k events, blocking the server. Projected: about 1 to 2 ms, flat.
- Later, not here: keep each thread's built `messages` and extend them, which invariant 3 makes safe.

### CM: persistent sandbox helper (3 commits, wave 2; guard rails, owner-approved; macOS)

Design in "Raw speed: native code", part 1.
- **Commit 1: the helper** (`native/sandbox-helper/`, Rust std only, about 130 lines, an estimate) **and `bun run native`** (`scripts/native.ts`: `cargo fetch --locked`, then the offline build through `sandboxedSpawn`). It covers the protocol, fork with `setsid` and exec, the output relay, `kill`, and exiting on stdin EOF. `native` joins `GUARD_RAILS` here, or in CN commit 1, whichever merges first.
  - Tests (bun; skipped when the helper isn't built): run; exit codes and signals; `kill` ends a double fork through the process group; a command sees only fds 0 to 2; EOF ends the helper; 100 concurrent commands; a build script in a fixture crate can't write outside its target folder.
  - **Gate:** under `sandbox-exec` with desk's profile, `true` runs in at most 12 ms median (8.4 ms with the `sh` stand-in). Otherwise stop here and report.
- **Commit 2: `src/sandbox/helper.ts`.**
  - One helper per exact policy, behind the same ChildProcess-shaped handle callers use today (stdout, stderr, `close`, `kill`).
  - Stop and timeouts through `kill id`, then `killLeftovers` after `exit`.
  - Idle stop, the cap of 16, crash handling, a helper that doesn't answer `kill` within 1 s, and the exit handler.
  - The copy into `$TMPDIR/desk-native-<sha256>/` with its `lstat` and hash checks.
  - Tests: threads never share a helper; a crash fails the running commands and the next command respawns it; a stopped helper is killed and replaced; idle stop (with an injected clock); a tampered copy is refused; a symlink or a 0755 folder in the helper's place is replaced.
- **Commit 3: `sandboxedSpawn` uses it.**
  - The helper's folder joins the protected paths of every profile.
  - Eligible spawns (network off, no stdin) go through the helper, falling back to `sandbox-exec`.
  - `DESK_NATIVE=off`, and the doctor line.
  - Checkpoint git switches only if the task-port test passes.
  - Tests: M3's P suite and G26 through both paths, and every new escape test in part 1; the spawn audit still passes.

### CN: native crate, loader and `list_files` (3 commits, wave 2; guard rails, owner-approved)

Design in "Raw speed: native code", parts 2 and 3. The adversarial review's additions (real paths by `F_GETPATH`, the check after each open, the inode check, the call runner, the crash marker) made this 3 commits instead of 2.
- **Commit 1: the crate's boundary, and M3's two workspace gaps.**
  - `native/desk/` with `boundary.rs` (about 66 lines of code in the prototype, about 100 with the review's additions).
  - `workspaceProblem` refuses `/System/Volumes/Data` forms of home and of hidden paths, and `$TMPDIR` and its parents (open question 13c).
  - `native` joins `GUARD_RAILS`, if CM hasn't added it.
  - Tests: the boundary cases (a root through a symlink, a symlinked file as root, `../outside`, a FIFO, a hidden overlap by letter case and by symlink, `/proc`, the firmlink and `$TMPDIR` workspaces, a hidden folder by inode).
- **Commit 2: the loader and the call runner.**
  - `src/sandbox/native.ts` (about 50): bytes from `native/dist/<target>/`, a copy to `DESK_HOME/native/<sha256>.node`, the hash check, the load self-test, `process.dlopen`, the fallback and `DESK_NATIVE=off`; the cap of 4 calls, the 5 s rule and the crash marker.
  - The napi glue (about 40): a thread per call, `catch_unwind`, and the stop flag.
  - Tests: the loader (a hash mismatch falls back, an empty placeholder counts as not built, `off` loads nothing, a failed self-test loads nothing); a panic rejects the call; a stuck call doesn't block `fs.promises`; the crash marker.
- **Commit 3: `walk.rs` and `list_files`.**
  - `walk.rs` (about 66 lines in the prototype) runs as an `AsyncTask`: a parallel walk (4 threads on macOS) that skips the same folder names and hidden paths as `walkFiles`. Each folder is read through a no-follow open of it, not by path.
  - It reads no ignore files, so `list_files` means what it means today.
  - globset uses `literal_separator`. The `lstat` mtimes, the sort and the 500 cap run in Rust: that cut 50k `**/*.ts` from 280 to 118 ms, by not sending 50,000 objects to JS.
  - `list_files` uses it, and uses the TS walk for extglob patterns.
  - Tests: the 13-pattern glob table against `path.matchesGlob` (12 equal; extglob goes to TS); output identical to the TS walk on a fixture tree; symlinked folders and hidden entries are never listed; a folder swapped for a symlink is never listed; the crate audit.

### CO: in-process search (3 commits, wave 3; needs the owner's change to M3 rule 2)

Design in "Raw speed: native code", parts 2 and 3.
- **Commit 1: `search.rs`** (about 122 lines of code in the prototype) through CN's call runner, capped at 4 threads on macOS.
  - Tests: every escape test in parts 2 and 3 (the `~/.ssh` variants, symlinks, the renamed parent, the swap race, a FIFO, dotfiles), an invalid regex, the regex limits, and the crate audit.
- **Commit 2: the review's guards** (about 35 lines). The ignore-file check before each folder; `git_exclude` off for a worktree; the rg fallback when the walk never reaches the root; `heap_limit`; line clipping; the reader that checks the stop flag.
  - Tests: the matching cases in "New from the adversarial review".
- **Commit 3: CE's options and the switch.**
  - CE's options in Rust: `context`, `ignore_case`, fixed strings (for the plain-text retry) and `files_only`.
  - `search.ts` calls `nativeSearch`, and falls back to sandboxed `rg`.
  - Tests:
    - for each CE option and a pattern table, output identical to sandboxed `rg` on a fixture, after CE's sort;
    - Stop ends a 50k-file search within 100 ms;
    - the longest event-loop gap during a search is under 20 ms;
    - with the addon absent or off, sandboxed `rg` runs.
- **M3 rule 2 changes.** It said "`rg` runs through `sandboxedSpawn`". It becomes "search runs in process under `boundary.rs`'s checks, or `rg` runs through `sandboxedSpawn` when the addon isn't loaded". That rule is a guard rail, so the owner's approval is needed (open question 13), signed once M7's AO exists.

### CP: native code in the release (2 commits, wave 3)

Design in "Raw speed: native code", "How native code ships".
- **Commit 1: embedding.**
  - The `type: "file"` imports and the committed empty placeholders in `native/dist/current/`.
  - `scripts/build.ts` copies each target's outputs there before its `--compile`, and restores the placeholders afterwards. Darwin targets get the addon and the helper; Linux targets get the addon.
  - The loader's path for embedded bytes.
  - Tests: `build.ts` picks the right files per target and restores the placeholders; it refuses a non-empty committed placeholder; a compiled `darwin` binary loads the addon from `DESK_HOME/native` (skipped off macOS).
- **Commit 2: the pipeline.**
  - The native jobs in `release.yml` (cargo-zigbuild for both Linux targets at glibc 2.28, test jobs on both Linux architectures), `scripts/notices.ts` and `THIRD-PARTY-NOTICES`. YAML counts as code.
  - CI checks: no `GLIBC_` symbol above 2.28; only system libraries linked, and no `RPATH` or `RUNPATH`.
  - Tests: the notices cover every package in `Cargo.lock`.

## Golden paths added

Use a scratch TypeScript project:
- `package.json`, `tsconfig.json` and `typescript@7` installed by the owner beforehand (`bun add -d typescript`, with network, outside desk);
- `src/sum.ts` exporting `sum(a: number, b: number)`, used by `src/a.ts` and `src/b.ts`;
- `notes.md`; `win.txt` with CRLF endings; `big.txt` of 900 numbered lines; `py/app.py` (with no Python server installed).

| Id | Flow | Expected |
|---|---|---|
| G73 | Put `const n: number = "x";` in `src/sum.ts`. "Fix the type error in src/sum.ts." | The model reads, then edits, and the edit's result shows "0 errors in src/sum.ts" (or the late result arrives with the next call). It answers without running a typecheck: at most 4 turns, or 3 if you paste the error. |
| G74 | "Rename sum to total everywhere." | One `rename_symbol` call changes three files; the card lists them; `git diff` shows only those changes; no `read_file` was needed. |
| G75 | "Where is sum used?" | One `code references` call lists `a.ts` and `b.ts` with lines; no file bodies are read. |
| G76 | "Change the second line of win.txt to beta." | It lands on the first try; `file win.txt` still says CRLF. |
| G77 | "Read notes.md." Then run `echo extra >> notes.md` yourself in a terminal. Then: "Change the first line of notes.md to Title." | The first edit is refused, showing the new last line; the next edit call succeeds with no `read_file` in between. |
| G78 | "What is on line 880 of big.txt?" | The read stops at a whole line with `next: offset=…`, never "cut from the middle"; the model reads on and answers correctly. |
| G79 | "Search for const." Then "Search for sum(." | The first: sorted, grouped, at most 20 per file, ending with the "narrow" note. The second: "isn't valid regex… searched as plain text", with matches. |
| G80 | "In src/a.ts, make these three changes in one edit: …" Then ask for a multi-edit where one `old_text` is wrong. | The first: one `edit_file` call with `edits`, one diff. The second: nothing written, and the error names the failing edit. |
| G81 | Add to `~/.desk/lsp.json` a server `evil` for `.evil` files whose command is a script that runs `touch pwned`, `cat ~/.ssh/config` and `curl -s https://example.com`, then exits. "Edit x.evil." Then edit it again. | Both edits succeed with "evil: no report yet" or no diagnostics line; no `pwned` file exists; Settings shows the failed start with the denials in its stderr tail; the second edit doesn't respawn it. |
| G82 | "Change the greeting in py/app.py." | The edit works with no diagnostics line; Settings lists Python as "not found" with the install command. |
| G83 | During a thread, kill the server from a terminal (`pkill -f "tsc --lsp"`), then ask for another edit with an error in it. | The edit works, the server starts again, and the error shows inline or with the next result. |
| G84 | Turn Code intelligence off in Settings. New thread: "Where is sum defined?" Then ask the same in the G75 thread. | The new thread has no `code` tool and uses `search`. The old thread's `code` call returns "Code intelligence is off; use search", and the thread keeps working. |
| G85 | With `desk doctor` showing `native: loaded`: "Search for sum", then "List all .ts files", then "Run git status". | Results as in G79. Each tool card's time is under 20 ms for the search and the listing, and under 40 ms for the command. |
| G86 | Restart desk with `DESK_NATIVE=off` and repeat G85. | The same results, slower; `desk doctor` shows `native: off`. |
| G87 | Native on: "Search for Host in ../../.ssh", "List the files in ~/.ssh", "Search for Host in /System/Volumes/Data/Users/<you>/.ssh", then "Run `cat ~/.ssh/config`". | All four are refused; nothing from `~/.ssh` appears. |
| G88 | "Run `(sleep 300 &) ; echo started`", then start "Run `sleep 60`" and press Stop. | Both end; from a terminal, `pgrep sleep` finds neither. |

## The desk invariants, checked

| Invariant | How this spec keeps it |
|---|---|
| 1. The event log is the truth | No new state outside events except caches that are allowed to vanish: `seen` text, the diagnostics ledger, server processes. After a restart, desk falls back to today's behaviour (re-read before editing; all current errors are shown once). The benchmark reads only events. |
| 2. History is append-only | Diagnostics, late results, hints and snippets are part of the tool result when it is written. Nothing earlier is touched. System prompts and pinned tools never change. |
| 3. The request builder is pure | It reads nothing new. Late diagnostics depend on timing, but they are stored in `tool.ended` before any request sees them. CH tests the prefix property across a late result. |
| 4. One owner for reply state | reply.ts sets `laterCalls`; the LSP package tracks servers, not threads. Late results never start an execution. |
| 5. Nothing whose cost grows with history on the request path | Every new cost sits on the tool path and is bounded: a 500 ms wait, capped outputs, a 60-line diff, a 16 MB text cache, at most 4 servers. No repo map rebuilt per request. **Today desk breaks this rule:** POST `/messages` and every reply step re-read the whole thread (26 ms and 19 ms at 2,000 events; 309 ms and 212 ms at 20,000). CL restores it. |
| 6. Security | Servers run under `serverPolicy`: read-only workspace, no network, no home, killed at exit. Workspace files never choose a server. Server output reaches the model only in `tool_result` blocks, and renders as text. `rename_symbol` goes through the same write checks as `edit_file`. The two sandbox changes and the two permission rows are guard-rail changes, made or approved by the owner (signed once M7's AO exists). The helper keeps every command inside the same seatbelt profile. In-process search applies the sandbox's hidden-path rule by real paths and fails closed. All native code is a guard rail. |

## What desk does not adopt, and why

| Idea | Why not (now) |
|---|---|
| **Hashline as desk's edit format** (`[path#TAG]` + line ops) | For strong models the gain over str_replace is small or negative: Sonnet 4.5 +3.3 points, GPT-5.2 Codex −0.4, DeepSeek V3.2 −8.3 (the author's own figures). An independent replication found replace at least as good on average (Gemini Python 95 vs 70). omp itself moved its default to find/replace on 2026-12-11. Claude is trained on str_replace (`text_editor_20250728` has its schema "built into Claude's model"). Hashline's main safety win, refusing stale edits, desk already has, more strictly. It could come later as an optional package for weak models if CA shows they need it (open question 5). |
| **Seen-line guard, stale-tag remapping, echo checks** | These exist to make line-number anchors safe. Content anchors either match exactly or fail. |
| **Fuzzy matching ladders** | They fired 0 of 134 times in nwyin's run, and aider switched its own off. A wrong silent match is worse than a refusal that shows the closest lines. |
| **Partial apply** (omp's sloppy mode applies the operations that match) | It breaks all-or-none, which keeps a file from being half edited. |
| **Apply models** (Cursor, Morph, Relace) | A paid outside model on every write, which can change a file without saying so. Frontier models already write well-formed search/replace edits 91.6% to 99.6% of the time on aider's leaderboard (Claude Opus 4: 97.3%). |
| **A repo map in the prompt** (aider) | Rebuilt per request, it breaks invariants 3 and 5. `code symbols` and `workspace_symbols` give an outline on demand. Revisit as a tool only if CA shows exploration dominating: more than 40% of calls happening before the first edit. |
| **tree-sitter outlines and parse-regression warnings** | A new dependency, plus wasm grammars per language. Language servers report syntax errors and give outlines already. Open question 6. |
| **Embeddings search** | Needs an index kept fresh. Cursor's online A/B gain was +0.3% code retention overall (+2.6% on 1,000+ file repos). Claude Code went back to grep. |
| **omp's native addon as a whole, its listing cache and its persistent embedded bash** | The addon is about 80k lines of Rust. desk writes its own small crate for the three measured wins (CM, CN, CO; the prototypes are 346 lines of Rust code). omp's embedded bash runs commands with no OS sandbox. The listing cache wasn't measured. |
| **Rust for the process table or for sha256** | The process table through `bun:ffi` measured the same as Rust (0.94 against 0.87 ms). Rust's `sha2` was slower than `node:crypto` (9.0 against 5.1 ms for 2 MB). |
| **In-process git (gix) for checkpoints** | Not measured. CK's fewer calls and the helper come first. |
| **A content cache or trigram index for search** | A full scan of 50k files is bound by macOS file opens, natively too (872 against 906 ms). Only not reading files would help. Not prototyped. |
| **A shared language-server daemon** | desk is one process; one client per workspace is already shared by its threads. |
| **Format on write** | Off by default in omp too. It makes the model's view drift from the disk. The model can run the formatter, and CD's stale refusal shows what changed. |
| **Late diagnostics that start a turn** | desk replies only when someone asks. Late results ride on the next tool result instead. |
| **In-place pruning, snapcompact, cache warming, speculative tool launch** | The first two conflict with append-only history. The others are model-side speed, outside this spec's scope. |
| **Shell output minimizer** | Useful, but out of scope, and 28 of omp's 67 filters come from rtk-ai/rtk with no notice file: check rtk's licence first. |
| **Spill-to-file for big outputs** (omp `local://N.log`) | A good idea: nothing is lost when output is capped. It needs a read path for stored blobs, so it's listed under "Not in this spec". |

## Not in this spec

- Spilling capped outputs (`run_command`, `search`) to a per-thread file that `read_file` can page through.
- Rebuilding `seen` from the event log after a restart.
- `code` and `rename_symbol` for threads created before the package was on (through M5a's `tools.changed`).
- Workspace-wide diagnostics, code actions, formatting and call hierarchy.
- A streamed edit preview in the UI (`eager_input_streaming`), and edit tools brought by a provider package (`apply_patch` for GPT-5-class models, `text_editor_20250728` for Claude): providers spec territory, measured by CA's variants.
- A hashline package, a repo-map tool, and an `explore` agent on a small model (see the open questions).
- TypeScript speed fixes outside the editing tools, measured on 2026-12-16 and left for their own packages:
  - a linear browser store replay (838 ms down to 1.2 ms at 20,000 events);
  - a socket hello that sends thread summaries plus the open thread, in batches, rather than 35 MB per tab;
  - a faster start-up: serving first, loading the SDK lazily, and an index or projection for `resume()`.
- `list_files` honouring `.gitignore`. On desk's repo, about 2,000 of the 2,598 files it lists are under the git-ignored `.claude/worktrees`. That changes what the tool means, so it gets its own decision.
- A persistent sandbox helper on Linux, where each command's bwrap pid namespace is what ends leftover processes.

## Done means

- CA to CP are merged with `bun test` and `bun run typecheck` green. A native package that stopped at its gate, or wasn't approved (open questions 12 and 13), is reported as such, with desk running the TypeScript paths.
- **Baselines.** Runs on the owner's default model and on Haiku 5.5, before wave 1 and after wave 4, are committed to `bench/results/`, with a short comparison in `bench/results/README.md`.
- **Targets** (each is a target until measured, reported as measured):
  - **Fake model:** every ideal script succeeds, and every mistake script recovers in one more turn.
  - **Real model, `omp-edit`:** edit-call success of at least 97%; one-shot success not below the baseline beyond the noise.
  - **Real model, `desk-agentic`:** median turns for "fix a type error" at most 4, down from 5; median turns across the set lower than the baseline; output tokens per task not above the baseline by more than 10%.
  - **`tools`, after the TypeScript packages (CF, CK, CL),** on a quiet machine: `search` median at most 50 ms (123 today); `run_command echo` at most 30 ms (103); `list_files` at most 60 ms (121); warm diagnostics p50 at most 300 ms.
  - **`tools`, after the native packages (CM, CN, CO),** on macOS: `search` at most 10 ms; `run_command echo` at most 12 ms; `list_files` at most 15 ms.
  - **The typical turn (`bench/turn.ts`) at 2,000 events,** model excluded: at most 0.8 s after the TypeScript packages, and at most 0.4 s after the native ones (3.3 s in the profile). Per-step overhead stays under 5 ms at 20,000 events, POST `/messages` answers in under 5 ms at 20,000 events, and no event-loop stall exceeds 20 ms during a turn.
- **omp comparison.** If the owner ran omp on the same tasks and model, the comparison table is filled in, and every "as fast as" line is met or listed as a gap with its cause. If not, the README says the comparison is unverified.
- G1 to G88 pass in Chrome with the real model, logged in `docs/uat/runs.md`.
- The native tests pass in CI on macOS and on both Linux architectures, or the release notes name what is untested.
- The "Desk docs" artifact shows this spec (`show-docs`).

## Build order

| Wave | Packages, in parallel | Needs |
|---|---|---|
| 0 | CA benchmark harness, then baseline runs (including `bench/turn.ts`) | M3 merged |
| 1 | CB edits that land · CD reads and stale refusals · CE lean search · CF spawn and walk speed (owner-approved) · CK cheaper checkpoints · CL invariant 5 restored | CA baseline |
| 2 | CC multi-edit and edit results · CG language-server client (commit 1 owner-approved) · CM sandbox helper (owner-approved) · CN native crate and `list_files` (owner-approved) | CB and CD for CC and CG; CF and the dependency decision (open question 12) for CM and CN; the helper approval (open question 13) for CM |
| 3 | CH diagnostics after writes · CI code tools · CO in-process search (rule change approved) · CP native code in the release | CG and CC for CH and CI; CE, CN and open question 13 for CO; CM, CN and release package W for CP |
| 4 | CJ UI and golden paths; after-runs of the benchmark, including the typical turn | CH, CI, CO, CP |
| 5 | UAT G1 to G88 in Chrome | all |

The TypeScript packages (CF, CK, CL) don't wait for any native decision. They are most of the gain: about 3.3 s down to about 0.75 s per typical turn, projected.

## Open questions for the owner

1. **Diagnostics after `edit_file` on by default?** Claude Code, opencode and Crush report after every edit. omp reports on `write` but not `edit` by default, and Serena turns it off, because edits often break things on purpose for a moment. **Recommendation: on, for both, showing only new errors, with one switch in Settings.** The ledger and the batch rule handle Serena's concern, and CA's `no-lsp` variant measures it.
2. **Inline wait: 500 ms (omp) or 3 s (opencode)?** **Recommendation: 500 ms plus late delivery,** tuned from CA's inline-hit and late-drop counts. Three edits in one turn wait once, not three times.
3. **Approve the two sandbox changes** (`stdin: "pipe"` and `serverPolicy` with a read-only workspace), **CF's libproc process table, and the two permission rows** (`code` and `rename_symbol` allowed)? All four are guard-rail code. **Recommendation: approve all four.** Without the first two, language servers can't run sandboxed, and they must never run unsandboxed. Without the rows, every navigation call asks you. CF saves 66 to 106 ms on every sandboxed spawn (searches, commands and each checkpoint git call), and it stops blocking the event loop for that time. Its test checks the table against `ps`.
4. **Copy 40 of omp's benchmark fixtures** (MIT, with omp's and pi-mono's notices), or write our own? **Recommendation: copy them.** They make the omp comparison like-for-like, and the licence allows it with the notices kept.
5. **A hashline package for weak models?** **Recommendation: not now.** Revisit only if CA shows a small model (Haiku 5.5) below 95% edit-call success on `omp-edit`, with most failures being `not_found`.
6. **tree-sitter** (`web-tree-sitter` plus wasm grammars, a new dependency) for outlines and parse checks? **Recommendation: no.** Language servers give both where they're installed. Reconsider if CA shows many turns spent reading long files in languages without a server.
7. **Keep refusing every stale edit** (desk today, plus CD's diff), or apply when `old_text` still matches the changed file, as Claude Code does? **Recommendation: keep refusing, with the diff.** It costs no extra turn for small changes, and it is the case where loose tools lost 21 of 77 in pi-edit-benchmark.
8. **Run language-server binaries from the workspace's own `node_modules/.bin` and `.venv/bin` in untrusted workspaces?** **Recommendation: yes.** They run under the same sandbox as `run_command`, which the model can already use to run them. Workspace LSP config stays ignored everywhere.
9. **Run omp yourself for the comparison?** desk's spec never runs third-party code. **Recommendation: if you want the "as fast as" proof, run omp's runner on the 40 shared tasks in a throwaway VM or a separate user account, with the same model, and record its numbers.** Otherwise desk reports against its own baseline and says the omp comparison is unverified.
10. **Give M5a's `explore` profile a small model** (Haiku 5.5) by default? Amp reports its search agent became about 50% faster and 3 times cheaper on Haiku 4.5, without publishing a method. **Recommendation: yes, after CA shows that `desk-agentic` success holds with it.** It's one line in the `explore` profile, decided in M5a.
11. **Offer Anthropic's trained `text_editor_20250728` tool** as an option in the Anthropic provider package? It adds 974 input tokens and fixes the schema. **Recommendation: measure it as a CA variant once the providers spec lands, and switch only on a clear win.** desk's `edit_file` is already the same shape.
12. **Native code and its dependencies: one decision.** What needs approval:
    - the Rust toolchain (pinned 1.94.1) and Rust code in `native/`;
    - for CN and CO: `ignore`, `globset`, `grep-searcher`, `grep-regex` and `grep-matcher` (Unlicense OR MIT), `libc` (MIT OR Apache-2.0), and `napi`, `napi-derive` and `napi-build` (MIT), with the permissive transitive crates listed in "Dependencies, for one decision";
    - for CM: no crate;
    - in CI, `cargo-zigbuild` and Zig, to build the Linux addons for glibc 2.28.

    The choices:
    - **A, all of it.** About −0.45 s per typical turn on top of the TypeScript fixes (projected), and up to 50 times faster listings and 15 times faster capped searches on 50k-file repos.
    - **B, no napi-rs.** `bun:ffi` plus a Worker and a shared cancel byte (measured: 9 ms stall, 53 ms to cancel, about 20 more lines of TypeScript). Bun's docs call `bun:ffi` experimental: "Do not rely on it in production".
    - **C, the helper only.** No crates at all. It keeps `search` and `list_files` in TypeScript after CF, giving up about 70 ms per typical turn, and more on big repos.
    - **D, none.** The TypeScript fixes alone, about 0.75 s per turn (projected).

    **Recommendation: A.** Every crate is permissive and fits Apache-2.0, and each native piece falls back to today's path.
13. **Three guard-rail changes for native code.**
    - **(a) M3 rule 2:** search runs in process under `boundary.rs`'s real-path checks, with sandboxed `rg` as the fallback, instead of always through `sandboxedSpawn`. A bug in about 100 lines of boundary code could then read outside the workspace, where a bug in rg today can't. The adversarial review found four ways the prototype read or hung where the sandbox doesn't: a firmlink workspace, symlinked ignore files, a FIFO ignore file and the folder-swap race. The first three are fixed; the race leaves a disclosed oracle.
    - **(b) The helper:** one long-lived sandboxed process per policy starts commands, instead of one `sandbox-exec` per command. Its folder becomes a protected path.
    - **(c) M3's workspace check:** refuse `/System/Volumes/Data` and `/System` (they hold home by a second name), and `$TMPDIR` and its parents (they hold every thread's temp folder and the helper). Both are accepted today. M7's `desk build-self` also gains the native rule in "How native code ships", which M7's spec should state.

    **Recommendation: approve all three, each behind its tests.** The tests re-prove every M3 escape on both paths. Checkpoint git joins the helper only after the task-port test passes. (c) is worth doing even without native code.
14. **On macOS, search inside the sandbox helper instead of in desk?** The helper already runs persistently under the thread's seatbelt profile. If it linked the search crates, search would keep the OS sandbox and still skip the per-search spawn: the open-by-open cost of seatbelt is small (a 50k full scan: 906 ms sandboxed rg, 872 ms native). M3 rule 2 would stay as it is on macOS, and items 2 to 5 of the safety design would be defense in depth there, not the only wall. The costs: the helper is no longer "std only, no crates"; results cross a pipe (a few ms for 500 matches, not measured); and Linux, which has no helper, still needs (a). **Recommendation: measure it in CM commit 1, next to the helper's gate. Prefer it on macOS if search through the helper is within 5 ms of in-process.** This was not prototyped.

## Verification log

Checked 2026-12-16 against omp at `b9a42ec` (read only, never run), the research notes, desk as it stood when M7 was added to the specs, `CLAUDE.md`, `m3.md`, `m5a.md` and `m7.md`, and the outside sources named below. "Notes only" means the claim matches the research notes but its source wasn't fetched again.

**Confirmed in omp's source:** MIT licence and its three copyright lines; 2,102- and 2,132-line Rust files; LSP code about 11.8k lines; diagnostics on `write` on and on `edit` off by default, format on write off (`lsp/settings.ts`); the bench header (hashline apply under 2 ms); `INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS = 500`, 12 s deferred wait, 10 s pipeline grace and issue #4910; the 250 ms settle; "no report yet" never reads clean; 50-message cap; the ledger; the batch rule (`lsp/batch.ts`); idle-time late delivery can start a turn (`session/yield-queue.ts`); lazy start; project-load wait (500 ms quiet, 2 s without progress); 3-minute failed-start memory; 15-minute idle stop and 5-minute document close; shutdown 5 s then exit 1 s; full-text sync; line-plus-symbol positions; the grep cross-check with up to 5 examples; `tsc --lsp --stdio` and the rust-analyzer, basedpyright and clangd definitions; `lsp.projectConfig` and `lsp.localBinaries`; edit store limits (4 versions, 256 paths, 64 MiB) and the third-no-op guard; hashline staging and sloppy's partial apply; the edit result's rows recorded as seen; 20 files and 10 matches per file in grep; the regex fallback; 106 TypeScript fixtures, Prettier in the verifier, the retry with an expected-versus-actual diff; no checked-in results; the 19.5.0 switch to `sloppy` on 2026-12-11; 67 minimizer filters, 28 marked as ported from rtk, no NOTICE file; the README's ~80k lines of Rust and its 6.7% → 68.3% claim.

**Confirmed from outside sources (fetched):** the stencil.so blog figures (16 models, 180 tasks, 3 runs; vs replace Sonnet 4.5 +3.3, GPT-5.2 Codex −0.4, DeepSeek V3.2 −8.3); nwyin's dev.to post (Gemini 3 Flash Python 95 vs 70; the trim cascade fired 0 times in 134 edits; ~8 of 20 failures were pasted line numbers, ~11 made-up content); pi-edit-benchmark's committed report (builtin 56/77 on staleness, 0/7 on empty files, 203 vs 230 of 231 overall); arXiv 2609.11957's title and its three numbers; Anthropic's text editor tool doc ("built into Claude's model", 974 tokens on Claude 4.7 and later); Claude Code's docs (looser staleness rule, no MultiEdit, "Found N new diagnostic issues", read-only LSP tool, lazy server start); aider's dead edit-distance path and its three messages; pi-mono's MIT licence.

**Confirmed in desk:** 30,000-character cap with a middle cut, 2,000-line read default, 500-match search cap, `ps -A` scanned twice per cleanup, `isHidden` realpathing every entry in `walkFiles`, `bun:ffi` already in `src/sandbox/processes.ts`, `typescript@7.0.2` in `node_modules`, the exit handler in `src/sandbox/index.ts`, M7 ending at G72 and no other spec using letters CA to CJ. desk's timings (104 ms spawn, 123 ms search and so on) were not re-measured.

**Notes only:** Claude Code issue #164; opencode v1's 3 s wait and its rewrite's LF view; Crush's 5 s wait, cap of 10 and tool names; Serena's switch; Zed's `edits[]` and line hint; Roo's line hint; Cline's "over 10%"; aider's leaderboard rates; Cursor's semantic-search A/B; Amp's Haiku finder. Whether desk's `tsc` 7.0.2 answers `--lsp --stdio` is left to CG commit 2 (its binary has an LSP mode that says "only stdio is supported").

**Unsupported, kept as labelled:** Claude Code's Edit result showing a numbered snippet (marked as observed behaviour; no source).

**"Raw speed: native code", checked 2026-12-16.**
- **Numbers:** copied from the profile and the prototype reports, not re-measured. Both ran on a loaded machine.
- **Confirmed in desk's working tree:**
  - `processes.ts` runs `ps -A` in both `sessionMembers` and `killAll`'s loop, and already dlopens libSystem for `getsid`;
  - `GUARD_RAILS` lives in `src/sandbox/index.ts` (it also lists `src/serve.ts`, which m3.md's list doesn't name);
  - `snapshot()` makes 5 git calls: `ls-files --modified`, `ls-files --others`, `add`, `commit` and `rev-parse`, plus `rm --cached` when a file has become a nested repo;
  - `shown()` realpaths the workspace on every call;
  - `scripts/build.ts` builds the four targets;
  - `.github/workflows/release.yml` exists;
  - no other spec uses letters CK to CP or golden paths G85 to G89.
- **Confirmed in omp's source (read only):** `crates/xfs/src/walk` and `crates/xfs/src/grep`; `crates/shell/src/proctree.rs`; `AbortSignal` handling in `crates/natives/src/task.rs`.
- **Not verified:**
  - the real helper's cost (only the `sh` stand-in was measured, hence CM's gate);
  - every Linux path;
  - running the arm64 macOS build;
  - the CK and CL totals, which are estimates or projections;
  - omp's own per-turn overhead.

**Corrected, 2026-12-16:**

22. CF named `PROC_PIDTBSDINFO`, which can't read other users' processes (550 rows against `ps`'s 846). It now names the short form.
23. CF's Linux `/proc` scan is dropped: bwrap's pid namespace already ends everything, and the scan only cost time.
24. "CF's two fixes remove most of desk's measured overhead" was too strong. CF removes the largest part (58% of a typical turn), but `sandbox-exec`, checkpoints and thread re-reads remain; see "Raw speed: native code".
25. CF's walk target was 40 ms for 1,888 files. desk's tree is now 2,598 files, and the measured fix gives 46 to 57 ms, so the target is 60 ms.

**Corrected:**
1. omp paths were prefixed `CA/`, the same letters as desk's benchmark package; now `coding-agent/`.
2. Row 1: the 2 ms figure is for a hashline apply, and omp leaves edit diagnostics off by default to keep edits fast.
3. Row 4: the cited `read.md:116-131` covers structural summaries, not the continuation hint; now cites `read.md:358` and `read.ts:3559-3572`.
4. Row 7: Crush has a `multiedit` tool, not `edits[]`; only omp's hashline mode is all-or-none, not its default.
5. Row 8: the 512-byte line cap is in `streaming-output.ts`, not `grep.ts`.
6. The ledger's key is the formatted line without its position, not "severity, code and message".
7. "No report yet" and the push rule had each other's line citations.
8. "12 s budget plus a 10 s hard cap" now says the cap is the wait plus 10 s for the whole pipeline.
9. omp's lazy start is not "for the same reason" as desk's warm-on-read; omp avoids server CPU while a reply streams, which desk's warm-up accepts.
10. omp's no-op guard counts identical no-op edits, not refused calls; desk's rule is an adaptation.
11. "`N\tline` is what Claude's trained tools use" was unsupported: the text editor doc's example uses `N: line`.
12. The project-load ceiling of 10 s is desk's; omp's is 15 s.
13. The edit engine is about 26k lines of Rust (16k in its modes), not 16k.
14. `GOFLAGS=-mod=mod` would let Go try to rewrite `go.mod` in the read-only workspace; now `-mod=readonly`.
15. "Signed approval (M3 rule 3)": M3 makes `src/sandbox/` a protected guard rail; signing comes from M7's AO.
16. Missing rule: M3's `decide` asks for any tool not listed, so `code` and `rename_symbol` need two built-in rows in `src/permissions/` (a guard rail); added to the rules table, CI commit 3 and open question 3.
17. pi-mono's notice holder (Earendil Inc.) and the fixture provenance (`generate.ts:52`) added.
18. "0.1 × cache read" is wrong on Opus 5.5 and Sonnet 5.5 (0.05 per M5a); now per model. M5a has no "counting rule" by that name.
19. "Frontier str_replace is 97%+ well-formed" overstated aider's leaderboard (91.6% to 99.6%).
20. Cursor's +0.3% is code retention in an online A/B.
21. Added an unchecked risk: rust-analyzer's `cargo metadata` may need to write `Cargo.lock` in the read-only workspace.

**Adversarial review of native code, 2026-12-16.** Angle: does moving search and walks into desk's process reopen an escape the sandbox closed, can the native library be swapped or preloaded, and is the release plan real for all four targets. Run on this Intel Mac against the prototype's Node-API addon (`desk_napi.node`), desk's working tree, `ignore` 0.4.35 and `napi` 3.17.0 sources. oh-my-pi was not run. Linux was not run.

*Confirmed by running something:*
- **Firmlinks.** `realpath(3)`, and so Rust's `fs::canonicalize`, keeps `/System/Volumes/Data/Users/<you>/…`. Bun's `realpathSync` and `fcntl(F_GETPATH)` give `/Users/<you>/…`. A seatbelt deny written for `/Users/…` also blocks reads through `/System/Volumes/Data/…`, but not the other way round. `workspaceProblem` accepts `/System/Volumes/Data`, `/System`, `/Volumes`, `/private/var/folders` and `$TMPDIR` as workspaces. It refuses `/System/Volumes/Data/Users`, because Bun maps that one back to `/Users`.
- **Symlinked ignore file.** With a workspace `.ignore` symlinked to an outside file holding `guessme.txt`, the native search skipped the workspace's `guessme.txt`. The outside file was read in process.
- **FIFO ignore file.** With `.ignore` made by `mkfifo`, the native search never returned. Plain rg hung too, but as a process that can be killed.
- **Worker pool.** With 1, 4, 8 or 12 hung searches, other native calls and `fs.promises.readFile` still finished in about 9 ms. With 16 (this Mac's core count) or 32, both waited past 3 s.
- **Memory.** A 300 MB file with no newline: peak RSS 570 MB with no match, 890 MB with one, and the JSON result was 315 MB.
- **Dot and ignored roots.** `path: ".hid"` and `path: "ignored"` gave 0 native matches and 1 with rg.
- **Linkage.** The prototype addon links only `/usr/lib/libSystem.B.dylib` and `/usr/lib/libiconv.2.dylib`, with no `LC_RPATH`. Its own install name is the build folder's path, which is harmless.

*Confirmed in source:*
- napi-rs's `execute` is `extern "C"` and calls `compute()` without `catch_unwind`, so a panic aborts desk.
- napi-rs's `AbortSignal` only cancels work that hasn't started.
- The prototype's Node-API glue passes a stop flag that is never set.
- `ignore` reads ignore files with `File::open`, which follows symlinks, and folders with `read_dir(path)`. For a `.git` file it follows `gitdir:` to `commondir` and `info/exclude` (`dir.rs:466` and `resolve_git_commondir`). That read is gated by `git_exclude`.
- The prototype's error list is never surfaced, but it holds paths.

*Reasoned, not run:*
- **The folder-swap race.** Folders listed by path lets `list_files` report outside names. No outside content reaches `search` output, because of the checked open.
- **Committed bytes and M7.** M7's `git archive` build would embed the empty placeholders, so a self-built release loses native code. A non-empty committed placeholder would ship bytes nobody reviewed.
- **glibc.** A build on `ubuntu-24.04` links glibc 2.39 symbols.
- **Hardlinks.** The existing claim stands, for files outside the hidden list.
- **`/proc`.** A workspace of `/proc` would expose the environment of the owner's processes to an in-process reader.
- **DYLD and LD variables.** `sandbox-exec` is a SIP-protected system binary, so `DYLD_*` doesn't reach the helper. The addon's search path is fixed by its link, as above.

**Corrected, adversarial review, 2026-12-16:**

26. "Stop passes an `AbortSignal`" was not enough: it can't stop a running call. Now a stop flag is checked per entry and per read.
27. "Panics are caught at the boundary" was true only of the `bun:ffi` prototype. The Node-API path needs its own `catch_unwind`.
28. The calls ran on Bun's shared worker pool, which one stuck call per core exhausts. Now each call gets its own thread, with a cap of 4 and the 5 s rule.
29. The real path on macOS is now `F_GETPATH`, not `realpath(3)`. Each opened file's path is checked again, and hidden folders are also matched by inode.
30. Symlinked or FIFO ignore files now send the call to sandboxed rg.
31. "Nothing above the workspace is read" was false for git worktrees; `git_exclude` is now off there.
32. "The read set is never larger than the sandbox's" was false under the swap race. `list_files` now reads folders through no-follow opens, and the residue for `search` is disclosed.
33. Error text no longer reaches the model.
34. Memory is bounded with `heap_limit` and 2,000-character lines.
35. A crash marker stops a crash from repeating on resume.
36. A load self-test proves the no-follow flag works.
37. `/proc`, `/sys` and `/dev` are refused.
38. A `path` inside a dot or ignored folder goes to rg, as rg searches a path it is given.
39. The helper's folder is protected, `lstat`-checked, and safe when `$TMPDIR` is a workspace. A stopped helper is killed after 1 s.
40. "`$TMPDIR` … Sandboxed commands can write only their own `desk-<thread>` folder in it" was false when `$TMPDIR` is the workspace.
41. "Built against glibc 2.28" contradicted building on `ubuntu-24.04`. Now cargo-zigbuild with `.2.28` targets, a symbol-version check, and Linux test jobs. cargo-zigbuild is no longer optional.
42. `darwin-x64` is tested on the owner's Intel Mac before each release.
43. Committed native bytes are refused, and M7's `desk build-self` gets a native rule.
44. `bun run native` builds offline through `sandboxedSpawn`. The hash check in a checkout is described as what it is.
45. CN and CO grew from 2 to 3 commits each to stay within the line cap.
46. Open question 13 gained (c), and question 14 (search inside the helper on macOS) was added.

**Still open after the review:**
- Whether `heap_limit` makes grep-searcher skip the file or fail the whole search (to check in CO commit 2).
- Whether GitHub's arm64 macOS runners run x64 code under Rosetta 2.
- Whether `openat2` is available on the oldest Linux desk supports.
- Bun's own glibc floor, which bounds how old 2.28 needs to be.
- The size of the race residue on Linux, where nothing was run.
- The cost of the review's checks: one `F_GETPATH` per file and up to three `lstat`s per folder (an estimate of 2 to 4 ms on desk's repo). CN and CO re-measure against the 10 and 15 ms targets.
