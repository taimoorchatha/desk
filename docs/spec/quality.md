# Code quality spec: checks, review and a measured default (P1)

Goal: desk's code is not just applied, it is good, and desk proves it with numbers. The owner asked for it on 2026-12-16: "for code editing stuff, speed is important, but i also care about getting the best quality code extracted. of course that is also configurable, but as a baseline, i want something impressive, and something that can be extended." Concretely:

1. **Nothing is reported done while it is broken.** Before a reply that changed files ends, desk runs the project's own checks (typecheck, lint, the tests near the change) in the sandbox, and gives the model a bounded number of rounds to fix what they find.
2. **A second reader looks at bigger changes.** A reviewer that did not write the code reads the diff for correctness first, then for reuse and simplicity, and every finding must name a line and how it fails.
3. **The owner picks the trade-off.** One picker beside model and effort, the **quality level**: `off`, `fast`, `balanced` (the default) or `thorough`, plus `max` when ultracode is on. Each level is plain data the owner can change.
4. **Anything can be a check.** A linter, a test runner, a security scanner, a script of the owner's or a reviewer agent all plug in the same way: one list, one small interface, one shape for findings.
5. **The benchmark shows the gain and the cost.** editing.md's benchmark gains a quality task set, so "impressive" is a measured claim: clean resolves, not just passing tests, at a stated cost in turns, tokens and seconds, with a stated margin of error.

"Fast" keeps editing.md's meaning: fewer model turns first, raw speed second. A clean change in the default level costs **no extra model turn**; the price is a few seconds of checks on a small project. Turns are spent only when a check fails or a change is big enough to review.

"Level" is this spec's word for a quality setting. "Profile" always means an M5a agent profile (a file in `~/.claude/agents/`).

Read first: `docs/principles.md`, `CLAUDE.md`, `docs/spec/editing.md` (the edit tools, diagnostics, `fileHooks` and the CA benchmark this spec builds on), `docs/spec/m3.md` (sandbox, `decide`, checkpoints), `docs/spec/m5a.md` (child threads, agent profiles, trust, `submit_result`, ultracode's patterns), `docs/spec/chats.md` (the fixed-line-plus-tool pattern for untrusted text, peer mode), `docs/spec/release-v0.1.md` (Y's pickers), `src/loop/reply.ts`, `src/tools/registry.ts`, `src/permissions/rules.ts`, `src/checkpoints/git.ts`.

**Starts after M3 is merged and editing.md's CA is built**, because the first thing built is the baseline (DA), as in editing.md. The mechanical pipeline (DB to DF) needs nothing else. Edit-time checks wait for editing.md's CH, the picker for Y, reviewer agents for M5a's BC and BE, and `max` for M5a's BG.

Package letters start at **DA**, and golden paths at **G90**.

## Sources

Research notes of 2026-12-16 (web, papers and docs; nothing third-party was run). Evidence grades: **A** an ablation or large study with numbers, **B** a vendor's own measurement, **C** guidance or anecdote. Where a grade-A source measures something next to what desk does, not the thing itself, the text says so.

- **Passing tests is not quality.** METR (March 2026, 296 test-passing SWE-bench PRs, 4 maintainers): maintainers merge about 24 points fewer than the grader passes, roughly half would not be merged [A]. PatchDiff (ICSE 2026): 29.6% of test-passing patches behave differently from the real fix, 27.3% of those change *more* than it [A]. aider's SWE-bench Lite run: 208 of 300 first attempts passed lint and tests, 61 were correct [A]. METR's 2025 pilot (18 issues, so small): lint, typing and docs problems were as common in test-passing PRs as in failing ones [A, small].
- **Mechanical gates:** SWE-agent's ablation, an edit tool that refuses syntactically broken edits 18.0% vs 15.0% without [A]. That is an edit-time syntax gate; **no published ablation isolates an end-of-turn typecheck-and-test gate.** Anthropic's SWE-bench scaffold (reproduce, edit, rerun) [B]. Claude Code enforces checks with a Stop hook rather than prompt emphasis [C].
- **Review:** same-context self-correction doesn't reliably help (Huang et al. 2023, reasoning tasks) [A]; self-repair gains are modest, and feedback from a *stronger* model helps substantially more (Olausson et al., ICLR 2024) [A]. Anthropic's Code Review raised PRs with substantive comments from 16% to 54%, under 1% of findings marked incorrect, $15-25 a review [B: it measures comments, not merged quality]. "A fresh reviewer does help, because it hasn't seen your reasoning" (Claude Code docs) [C]. Agent PRs ignore reuse and carry more redundancy (MSR 2026) [A, abstract only, no effect size]. Reviewers asked to "be conservative" report less; ask for everything and filter after; tell them to skip style, or fixing every finding adds abstraction layers [B, C]. **No source measures a same-model, fresh-context reviewer's effect on merged quality;** DA measures it.
- **Conventions files:** no significant change in success (ICLR 2026, arXiv 2602.11988); LLM-written files cost 20-23% more; agents do follow concrete commands [A].
- **Prompting:** "double-check" and "verify" lines cause over-verification on current Opus models, with no loss in quality when removed; a runnable command is what helps [B].
- **Best-of-N:** +5 to +8 points at N = 5 to 10 on SWE-bench Verified, at N times the tokens (CodeMonkeys, Anthropic, OpenHands) [A, B]. **Planner/editor split:** on aider's 2024 editing benchmark +3 to +5, including +3.1 for Sonnet planning for itself; on aider's polyglot, o1 planning for Sonnet did not beat o1 alone. One benchmark of single-file exercises, about twice the latency [A, narrow].
- **Measuring:** SWE-bench's hidden fail-to-pass and pass-to-pass tests; aider's test restore; SWE-bench Verified's labellers flagged tests that reject valid solutions in 61% of sampled tasks; LLM judges have position, length and self-preference biases, and rankings hold better than scores [A].
- **desk itself,** at HEAD on 2026-12-16: `tsc --noEmit` (TypeScript 7, native) takes 0.77 s and the full `bun test` 42.3 s on the owner's Mac (research notes; not re-timed here). A large project on TypeScript 5 can take tens of seconds to typecheck.

## Where desk is today

| Thing | Today | Gap |
|---|---|---|
| End of a reply | `run()` in reply.ts ends the execution at the first step with no tool calls | Nothing runs between "the model says it's done" and `execution.ended` |
| Checks | The model may run `tsc` or tests through `run_command` if it thinks to | Nothing guarantees it; output is raw and middle-cut at 30,000 characters |
| Checkpoints | Q is built: reply.ts snapshots before every step that runs a non-parallel tool; `changedSince` exists | Nothing uses them to scope checks or review |
| Permissions | `decide` is built, with the M3 rows | No row for any check tool |
| Diagnostics, navigation | Specified in editing.md (CG, CH, CI), not built | |
| Review | None | Every change is judged only by the model that wrote it |
| Measurement | editing.md's CA is specified: edit success, turns, tokens, time | Nothing measures whether the code was good |

## What desk adopts, in order of gain per cost

Two gates, because the evidence says one isn't enough: a **mechanical gate** (it builds, types, lints, the nearby tests pass, the diff stays in scope), where most measured wins are, and a **judgement gate** (a fresh reader checks correctness, reuse and simplicity), where METR's remaining gap is.

| # | Stage | Evidence | Gain | Cost | Default | Package |
|---|---|---|---|---|---|---|
| 1 | **A scope line and the exact check commands** in the thread's prompt; no "double-check" lines | PatchDiff scope creep [A]; agents follow concrete commands, overviews don't help [A]; over-verification [B] | Fewer widened changes; the model runs the right command | ~0: two sentences, cached | `fast` and up | DE |
| 2 | **New errors in the edit result** (editing.md CH), plus fast per-file linters through the same hook | Closest measurement: SWE-agent's edit-time syntax gate, +3 points [A]; reporting without refusing is unmeasured | Breakage caught with 0 extra turns | ≤ 500 ms per edit, shared with CH's wait | `fast` and up | DG |
| 3 | **Mechanical gate at the end of the reply:** typecheck, lint, tests that touch the change, house rules; error findings go back to the model for a bounded number of fix rounds | Anthropic scaffold [B], Stop-hook practice [C]; SWE-agent's gate [A] is the nearest ablation, not this one | Nothing ends broken; the commonest failure (it doesn't build or a nearby test fails) fixed without the owner | 1-10 s when clean on a small project; +1 user note and 2-5 steps per failed round | `balanced`: 2 rounds | DB, DD |
| 4 | **House rules and scope** at the gate: diff size, files touched, tests edited or skipped while failing, new dependencies, leftovers (`.only`, `debugger`, `// ... existing code`, added `@ts-ignore`) | Unmerged agent PRs are larger [A, abstract, correlational]; aider's lazy-comment count [A] | Catches the wrong-but-passing shapes cheaply | ~0: a diff and a few regexes | `fast` and up | DF |
| 5 | **The project's formatter** on changed files that were already formatted before the change, once per gate run | Practice [C] | Formatting never depends on the model's memory, without reformatting code the change didn't touch | 0.2-1 s; a checkpoint first | `balanced` and up, trusted workspaces | DD |
| 6 | **A fresh-context reviewer** for changes over 30 lines or 2 files: correctness, then reuse and simplicity, skip style, every finding with `file:line` and a failure scenario | Anthropic Code Review [B]; Claude Code practice [C]; MSR reuse [A]; Huang and Olausson say same-context review is weak [A] | Aims at the maintainer gap METR measured; unmeasured until DA | One reviewer child: 50-150k tokens, 1-3 min | `balanced` (thresholded, kept only if DA shows a gain), `thorough` (always) | DI |
| 7 | **A verification pass** on reviewer findings: a second reader confirms or refutes each one; only confirmed ones reach the model as errors | Anthropic Code Review's verify step [B] | Fewer false findings, so fewer needless edits | One more child | `thorough` | DI |
| 8 | **Adversarial verify and fix loop** through ultracode (3 verifiers per finding, majority, up to 5 rounds) | M5a's patterns; best-of-N literature [A] | The strongest setting | Up to the workflow's 2M tokens | `max` | DJ |

Opt-in: a same-thread review round before M5a (DH), off by default because the evidence for same-context review is weak. Later: best-of-N attempts in parallel worktrees (needs M7), a planner step, test-first mode. See "What desk does not adopt".

**No Rust in desk for this.** The speed that matters is the checkers', and they are the project's own binaries. Where a faster drop-in exists (oxlint for ESLint: 2.53 s vs 20.8 s on vuejs/core in Oxc's own benchmark [B]), the owner points a check at it in `quality.json`.

## How this fits editing.md

editing.md owns the edit tools, the language servers, `fileHooks`, `ctx.laterCalls` and the CA benchmark. This spec owns what happens around them. Neither duplicates the other:

| Concern | editing.md | This spec |
|---|---|---|
| Errors right after an edit | CH: language-server diagnostics in the edit result, new ones only, 500 ms inline, late ones ride the next tool result | DG adds owner-configured fast linters as more `fileHooks` in the same list, with the same rules. It adds no second diagnostics path |
| Callers broken by a change | "found with `code references` or the project's own typecheck" | The gate's typecheck is that typecheck, run on the whole project once per gate run |
| Formatting | Not on write: the model's view would drift from the disk | Kept. The formatter runs at the gate, only on changed files that were formatted before the change. If the model edits such a file again, CD's stale refusal shows what changed |
| Starting turns | Late diagnostics never start a turn | Kept. The gate never starts an execution on an idle thread. It continues the execution that is still running, before `execution.ended`, under the owner's standing consent (the level). A note left unanswered by Stop or a crash is never answered on its own |
| Navigation for reviewers | CI's `code` tool | Reviewer children get `code` when the parent has it pinned |
| Benchmark | CA: `omp-edit`, `desk-agentic`, `tools`; metrics from events; `--variant` | DA adds the `desk-quality` set, scorers and a judge, and runs every level as a variant on all four sets |
| Speed targets | `search` ≤ 50 ms, spawn ≤ 30 ms, 4 turns for a type fix | The gate must not undo them: `desk-agentic` median turns unchanged in `balanced`, wall time ≤ 1.1 times `off` |

## The pipeline, end to end

What happens when a reply in a `balanced` thread changed files:

1. **While working.** Each `edit_file` or `write_file` result carries new language-server errors (CH) and new findings from checks tagged `@edit` (DG). The model may call `check` at any time.
2. **The model ends its turn** (a step with no tool calls, no error). reply.ts asks the `turnGates` list before ending the execution.
3. **Did anything change?** The base is the execution's first `checkpoint.created`. `changedSince(base)` gives the changed files. None: the gate does nothing.
4. **Format,** if a formatter applies and the thread's pinned trust is `trusted`: only files new in this execution, and changed files whose base version the formatter would leave unchanged (desk pipes the base text through the formatter's stdin mode with the file's path, so the same config applies). reply.ts snapshots first, the formatter writes, and `quality.formatted {run, files}` lists the files whose bytes changed. A file that wasn't formatted before is left alone and listed on the card, so the formatter never adds churn to lines the change didn't touch.
5. **Run the gate's checks** in parallel, sandboxed, scoped to the changed files: typecheck (whole project, because callers break), lint on changed files, tests that import a changed file plus changed test files, house rules. `quality.started` is appended first, `quality.ran` with every result after.
6. **Flaky or real?** Test files that failed are run once more, alone. A test that passes on the re-run is `flaky`: a warning on the card, never a round.
7. **New or old?** If there are error findings and no cached result for the base tree, desk re-runs only the failing checks, only on the failing files or tests, on an export of the base tree (see "Pre-existing findings"). Findings that fail there too are listed as pre-existing and never start a round.
8. **New errors:** the gate returns a note, reply.ts appends it as `msg.user {from: {quality: run}}` and runs another step in the same execution. The model reads the findings with `quality_report`, fixes what is real, says why for what isn't, and ends its turn. That is one **fix round**. Back to step 3, until a stop rule fires.
9. **All checks pass and the change is over the review threshold:** one review (DI, with the `agents` package). Its error findings go back the same way, as one **review round**, which doesn't count against `fixRounds`. The gate then runs the mechanical checks once more (no second review); if they fail, any fix rounds left apply.
10. **The execution ends.** The `quality.ran` card under the reply shows what ran, what was fixed, and anything left.

**Stop rules,** checked after every gate run, first match wins:
- Stop, a drain, or an owner message waiting: no note; the owner's message goes first and the card shows the results;
- every check passed and no review is due: done;
- the level's fix rounds are used up (and the one review round, if any): done, with failures listed;
- the model's last turn changed no file since the previous gate (the formatter's own writes don't count): done, with its findings marked "disputed by the model" (the model may disagree, and fixing every finding is how abstraction creep starts);
- two rounds in a row without fewer new error findings: done ("no progress");
- a round ended with more new error findings than the one before: done, and the card offers "Rewind to before round k" (never automatic: rewinding stays the owner's action, M3);
- the quality budget is spent, or the review time limit passed: done, saying so.

So an execution has at most `fixRounds` + 1 rounds, each bounded by the step cap, the quality budget and the time limits. A check that always fails can cost at most those rounds once; in the next execution its findings are pre-existing at the base and start nothing.

**Warnings and nits never start a round.** Only `error` findings do. Warnings appear in `quality_report` after the errors; `info` findings (reviewer nits, diff-size notes) go only to the owner's card. A check that couldn't run (`blocked`, `timeout`, `error`, `skipped`) never starts a round either.

**An unanswered note is never answered on its own.** If Stop or a crash lands between appending a note and the model's next step, the note stays in history, and `needsReply` ignores a trailing `msg.user` whose `from` is `{quality}`, so neither the end-of-execution check nor `resume()` starts a reply for it. The next owner message follows it.

### Pre-existing findings

A gate must not make the model fix what was already broken. desk keeps a result cache keyed by (check id, definition hash, tree hash, the argv's file list). For whole-project checks (the typecheck) the base tree is often the tree the previous reply's gate ended on, so the baseline is already cached. File-scoped checks rarely hit, because the file list differs.

When there's no hit, the baseline is lazy: only when a gate run has error findings, desk exports the base commit from the shadow repo into the run's temp folder (`git archive`, as M7's checks do), links the workspace's dependency folders (`node_modules`, `.venv`) read-only beside it, and re-runs only the failing checks on only the failing files or tests. A finding is pre-existing when its key (check, path, rule, message without line and column) appears in both. Clean gates never pay for this.

### Which checks the gate runs (TypeScript and JavaScript)

Built-in definitions are data in `src/quality/definitions.ts`, like editing.md's language servers. desk runs a project's own binary with fixed arguments, chosen by the project's config files. It never runs `package.json` scripts by default, because their text is workspace-chosen; the owner can map a check to a script in `quality.json`.

| Check | Tags | Applies when | Command | Parser |
|---|---|---|---|---|
| `tsc` | `@typecheck` | `tsconfig.json` and `typescript` in `node_modules` (or `tsc` on `PATH`) | `tsc --noEmit --pretty false -p .` | `tsc` |
| `bun-test` | `@tests` | `bun.lock` or `bunfig.toml` | `bun test --reporter=junit --reporter-outfile=<tmp> -- <test files>` | `junit` |
| `vitest` | `@tests` | a `vitest.config.*` and a local binary | `vitest run --reporter=junit --outputFile=<tmp> <test files>` | `junit` |
| `eslint` | `@lint`, `@edit` | `eslint.config.*` and a local binary | `eslint --format json -- <files>` | `eslint-json` |
| `biome` | `@lint`, `@edit`, `@format` | `biome.json(c)` and a local binary | `biome lint --reporter=json <files>`; format: `biome format --write <files>`; base check: `biome format --stdin-file-path=<path>` | `biome-json` |
| `prettier` | `@format` | a Prettier config and a local binary | `prettier --write -- <files>`; base check: `prettier --stdin-filepath <path>` | `exit-code` |
| `house-rules` | `@rules` | always (a code check, DF) | none | none |

Python (`ruff`, `pyright`, `pytest`), Rust (`cargo check`, `clippy`, `cargo test`, `rustfmt`, with `CARGO_TARGET_DIR` in the check's cache folder and `--offline`) and Go (`go vet`, `go test`, `gofmt`, with `GOFLAGS=-mod=readonly`) follow the same pattern; DB ships them as definitions with parser tests, and they are measured only where the owner has projects in those languages.

- **Files are argv entries, never shell text.** A changed file named `--fix` comes after `--` or as `./--fix`.
- **"Tests that touch the change"** are the changed test files plus test files that import a changed module, found with one sandboxed `rg` over test files. If none are found, the gate says "no tests cover these files" as a warning. `thorough` runs the whole suite.
- **Detection never reads workspace check config.** Definitions come from desk and `~/.desk/quality.json` only. A workspace's `.desk/quality.json` counts only when the thread's pinned `trusted` is true and the file's hash is approved in `trust.json` (M5a owner decision 2); otherwise it is ignored and Settings says so.
- **Check ids follow a name rule,** `[a-z0-9-]{1,32}`, because they appear in the gate's note. Anything else is refused when the config is read.
- **A binary the sandbox can't read** (under home, outside the toolchain folders) is reported as "found but outside the sandbox's readable folders; add it to DESK_READABLE", as editing.md does.

### House rules (DF)

Each rule looks only at added lines or at what the change made worse, so old code never trips it.

| Rule | Severity |
|---|---|
| Added `.only`, `debugger`, an elision comment (`// ... existing code`), or a `.skip`/`xit`/`test.todo` on a test | error |
| A file the change pushed over `maxFileLines` (when set) | error |
| Added `console.log`, `@ts-ignore`, `@ts-expect-error` or `any` | warning |
| A test file edited in a round whose tests were failing, or fewer test cases in a file than at the base | warning ("check it was the test that was wrong") |
| A new dependency in `package.json` | warning, and on the owner's card |
| A diff over `maxDiff`, or more files than `maxFiles` (when set) | info |

`maxFileLines`, `maxDiff` and `maxFiles` are off unless `quality.json` sets them, so a new workspace isn't judged by desk's own rules.

### The sandbox for checks

A check runs model-influenced code: the model can write the tests, an `eslint.config.js`, a `vitest.config.ts` or a `bunfig.toml` preload that the check then executes. So a check never gets more than `run_command` would.

- **`checkPolicy(workspace, runTmp, cacheDir)`**, beside editing.md's `serverPolicy`: the workspace read-only, network off, the hidden and protected paths of `defaultPolicy`. Writable only a per-run folder, `$TMPDIR/desk-check-<run>-<check>` (where `TMPDIR` and reporter files go, deleted after the run), and a per-workspace build cache, `$TMPDIR/desk-check-cache-<sha1 of workspace>-<check>` (where `CARGO_TARGET_DIR` and `GOCACHE` point). Two threads' gates in one workspace never share a reporter file. It is a change in `src/sandbox/`, a guard rail, so the owner makes or approves it.
- **A check that writes** (`@format`, or one the owner marks `writes: true`) uses `defaultPolicy` instead, only when the thread is pinned `trusted`. reply.ts snapshots before it, so it is rewindable like any step. In an untrusted workspace, writing checks run under `checkPolicy` in check-only mode (`--check`) and report instead of writing (open question 4). The `check` tool never runs a writing check except in check-only mode.
- **Permissions.** Every check passes `decide` twice: as tool `check`, and as `run_command`, each with the command line as its resource. It runs only if both allow. A built-in row allows `check` (owner-approved, like editing.md's `code` row); the `run_command` decision is the owner's existing one. So an owner whose rules make `run_command` ask or deny gets no automatic checks; the gate skips them, says so on the card, and never opens an approval card on its own.
- **Peer mode.** In a peer-started execution the gate runs no checks at all; the card offers "Run checks", which is the owner's own action. The `check` tool there asks, as every non-read does (chats.md).
- **Blocked is not failed.** A test whose output shows a sandbox denial (`EPERM` or "Operation not permitted" on a socket to 127.0.0.1, a write to the read-only workspace, a DNS or connect failure with network off) is classed `blocked`. Blocked results never start a round: the model must not "fix" the sandbox. macOS loopback for tests can come from M7's check policy later (open question 5). The match is on output the workspace controls, so a test can make itself `blocked`; that only costs a round it would have had.
- **Time limits:** 60 s per check (300 s for `@tests` in `thorough`), and the level's `checkSeconds` for one gate run. A check over its limit is killed (`killTree`) and reported `timeout`, never `failed`.
- **A check that keeps timing out is paused.** After two gate runs in a row in which a check timed out in this workspace, later gates skip it ("paused after two timeouts; run it with `check`, or raise its timeout") until its definition changes. This is kept in the result cache, so a lost cache just tries again. A slow typecheck on a big project costs one minute twice, not on every reply.
- **The workspace can change under a check.** Checks read the live workspace; another thread writing there during a check is a race `run_command` has too. `quality.ran` records the tree hash taken before the checks.

## Quality levels

A level is data: which tagged checks run, how many fix rounds, when to review, and the budgets. The owner picks one per chat with a picker beside Y's model and effort, and sets a default globally or per workspace.

| Field | `off` | `fast` | `balanced` (default) | `thorough` | `max` |
|---|---|---|---|---|---|
| Scope line and check commands in the prompt | | yes | yes | yes | yes |
| `@edit` checks after each write (DG) | | yes | yes | yes | yes |
| `tags`: checks run | | `@typecheck`, `@lint`, `@rules` | `@format`, `@typecheck`, `@lint`, `@tests`, `@rules`, `@review` | the same, plus owner tags such as `@security` | as `thorough` |
| `tests` | | | `near` (tests near the change) | `all` (the full suite) | `all` |
| `fixRounds` | | 0: reports to the owner after the reply, in the background ("Fix these" button) | 2 | 3 | 5 |
| `review` and `reviewWhen` | | | `agents`; more than 30 changed lines or more than 2 files | `agents`; every change | `agents`; every change |
| `reviewers` and `reviewEffort` | | | 1, both lenses, the parent's model at `medium` | 2 in parallel (correctness; reuse and simplicity) at `high` | as `thorough` |
| `verify` | | | `none` | `one` verifier | `majority`: 3 verifiers per finding (ultracode) |
| `reviewAlongside` | | | no: after the mechanical checks pass | yes: alongside the first gate run's checks | yes |
| `budget` (tokens per execution) | | 0 | 400,000 | 1,200,000 | the workflow's 2,000,000 |
| `checkSeconds` (one gate run) | | 30 | 120 | 600 | 600 |
| `reviewSeconds` | | | 300 | 600 | the workflow's own |
| `needs` | | | none (no review without `agents`) | `agents` | `ultracode` on |

- **Why `balanced` is the default.** It is where the strong evidence is (a mechanical gate with feedback, scope checks), plus a fresh reviewer on changes big enough to need one, which DA must show earns its cost. A clean, small change costs no extra turn. `fast` is for quick work where the owner reads every diff anyway. `thorough` is for changes headed for a merge. `max` is for "spend whatever it takes".
- **Without the `agents` package, `balanced` has no review** and the card says so. The same-thread review (DH) is never a silent fallback; it runs only in a level with `"review": "same-thread"`.
- **`fast` never delays the reply.** Its checks start in the background after `execution.ended`; the card fills in a second or two later on a small project. "Fix these" sends an ordinary owner message ("Fix the problems in check run q-…"), so nothing happens without the owner. A new execution in the thread cancels a background run still going, and the card says "not checked: a new reply started". A drain kills it.
- **Effort stays separate.** The level never changes the thread's effort (Y's picker); it sets only the reviewers'. Fix rounds run at the thread's effort.
- **The budget** counts the tokens of every step after the first quality note in the execution, plus reviewer children (M5a's counting: cache reads at one tenth). It's a ceiling under `DESK_QUALITY_BUDGET` (default 2,000,000), read only from the launching shell. Reviewers also draw from M5a's root ceiling.
- **Levels are open.** The owner defines new ones in `quality.json` (say, `ship`: `thorough` plus `@security`); a package can contribute one (ultracode contributes `max`). A level whose `needs` aren't met is greyed out with the reason.
- **Where a thread's level comes from:** the picker's value at creation. The picker starts at the last level used in that workspace (remembered in `localStorage`, as Y remembers model and effort; per workspace, because projects differ), else the workspace's configured default, else the global one, else `balanced`. `thread.created.quality.level` pins it. A change mid-thread appends `quality.level_changed {level}` and applies from the next gate. The picker is disabled while a reply runs, and the route returns 409, like Y's.

### Configuration

```jsonc
// ~/.desk/quality.json: every field optional; built-ins work with no file
{
  "level": "balanced",
  "levels": {
    "balanced": { "fixRounds": 3, "reviewWhen": { "lines": 50, "files": 3 } },
    "ship": { "extends": "thorough",
              "tags": ["@format", "@typecheck", "@lint", "@tests", "@rules", "@review", "@security"] },
    "self": { "extends": "balanced", "review": "same-thread" }
  },
  "checks": {
    "eslint": { "disabled": true },
    "oxlint": { "argv": ["oxlint", "--format", "json", "--", "{files}"], "parser": "eslint-json",
                "tags": ["@lint", "@edit"], "applies": { "markers": [".oxlintrc.json"] } },
    "semgrep": { "argv": ["semgrep", "--sarif", "--config", "/opt/rules", "{files}"], "parser": "sarif",
                 "tags": ["@security"] }
  },
  "reviewers": [{ "agent": "security-reviewer", "tags": ["@security"] }],
  "houseRules": { "maxFileLines": 500, "maxDiff": { "code": 150, "tests": 150 } },
  "workspaces": { "/Users/me/code/desk": { "level": "thorough" } }
}
```

- **Layers, most specific wins:** built-ins; `~/.desk/quality.json`; its `workspaces` entry for the exact real path (never a subfolder match, as `trust.json`); a trusted workspace's hash-approved `.desk/quality.json`; the thread's pinned level and `quality.level_changed`. An entry merges field by field, and a field whose value is an object or a list is replaced whole; `disabled: true` turns a check off (editing.md's `lsp.json` rules). So `ship` above lists every tag it wants, and `reviewWhen` is a whole threshold.
- **Read at each gate, recorded in `quality.ran`.** Only the level name and the prompt text are pinned, because only they reach the model's request. Check definitions are read live, so fixing a broken check takes effect at the next gate, and each `quality.ran` records which definitions (and hashes) ran.
- **Settings shows the effective value of every field and where it came from,** every check as found, missing (with its install command), unreadable (with the fix) or paused, and each level's availability.
- **Asking is a way to configure.** `~/.desk` is hidden from the model, so it can't edit `quality.json`. It can draft the JSON in its reply; Settings has an editor for the file. An approval card for model-proposed changes is listed under "Not in this spec".

## Extensibility: a check is a package

Every check, from `tsc` to a reviewer agent, is registered in one list, `qualityChecks` in `src/quality/checks.ts`, and has the same small interface:

```ts
type QualityCheck = {
  id: string;                     // "tsc", "house-rules", "reviewer", "semgrep"
  title: string;
  tags: string[];                 // "@typecheck", "@lint", "@tests", "@format", "@rules", "@edit", "@review", or the owner's own
  writes?: boolean;               // true: a checkpoint first, defaultPolicy, trusted workspaces only
  applies(workspace: string): Promise<Applies | null>;   // null: not here
  run(input: CheckInput, ctx: CheckCtx): Promise<CheckOutcome>;
};
type Applies = { found: string };  // "tsc 7.0.2 in node_modules", shown in Settings
type CheckInput = {
  workspace: string; base: string; changed: string[]; scope: "changed" | "all"; applies: Applies;
  added: { path: string; line: number; text: string }[];   // the change's added lines, from the diff
};
type CheckCtx = {
  spawn(argv: string[]): Promise<SpawnResult>;   // under the check's policy, with its deadline
  read(path: string): Promise<string>;           // contained like read_file
  signal: AbortSignal; deadline: number; tmp: string; threads?: HostSeam;
};

type CheckOutcome = {
  status: "passed" | "failed" | "blocked" | "timeout" | "skipped" | "error";   // error: the check itself broke
  summary: string;                // "3 errors in 2 files", "12 tests, 1 failing"
  findings: Finding[];
  tail?: string;                  // last 30 lines of raw output when nothing parsed
};
type CheckResult = CheckOutcome & { check: string; ms: number };   // the runner adds these
type Finding = {
  severity: "error" | "warning" | "info";
  message: string;                // one line
  path?: string; line?: number; column?: number;
  rule?: string;                  // "TS2322", "no-unused-vars", "CWE-79"
  detail?: string;                // a failure scenario, a failing assertion; at most 2,000 characters
  status?: "new" | "pre-existing" | "flaky" | "confirmed" | "refuted" | "unsure" | "disputed";
};
```

Three ways to make one, from least to most code:

1. **A command check, as data.** An entry in `quality.json` (or a built-in definition): `argv` with `{files}` and `{tests}` placeholders, `tags`, `applies` (root markers, a binary), `writes`, `timeout`, `severity` (for parsers that don't give one; default `error`), and a `parser` from the registered parser list: `tsc`, `eslint-json`, `biome-json`, `junit`, `sarif`, `lines` (`path:line[:col]: message`) and `exit-code`. SARIF covers most security scanners (Semgrep, CodeQL, Bandit). A parser never throws: output it can't read makes the check's status `error` with one warning, "could not read <check>'s output", and the tail, so a broken check never starts a round. An owner's script just prints `path:line: message` lines, and lives in a folder the sandbox can read (`DESK_READABLE`).
2. **A code check.** A TypeScript module exporting a `QualityCheck`, plus one line in `qualityChecks`. `house-rules` is one. Until M8, this is a change to desk's source (through M7's self-edit flow in an installed copy); when M8's packages arrive, the list is filled by packages instead. A whole check fits in one small file:

   ```ts
   // src/quality/env-reads.ts: process.env is read only in src/config.ts
   export const envReads: QualityCheck = {
     id: "env-reads",
     title: "process.env only in config.ts",
     tags: ["@rules"],
     applies: async () => ({ found: "always" }),
     async run(input) {
       const findings: Finding[] = [];
       for (const added of input.added) {
         const isConfig = added.path === "src/config.ts";
         if (isConfig || !added.text.includes("process.env")) continue;
         findings.push({ severity: "error", path: added.path, line: added.line, message: "read process.env only in src/config.ts" });
       }
       const status = findings.length > 0 ? "failed" : "passed";
       return { status, summary: `${findings.length} found`, findings };
     },
   };
   ```
3. **An agent check.** A reviewer is a check whose `run` creates a child thread through the host seam with an agent profile and a result schema. The built-in reviewers are `desk`-source profiles (`quality-reviewer`, `quality-verifier`), tagged `@review`. An owner adds one by writing an agent profile in `~/.claude/agents/` (say `security-reviewer.md`) and listing it in `quality.json` under `"reviewers": [{"agent": "security-reviewer", "tags": ["@security"]}]`. Workspace profiles count only in a trusted workspace, hash-approved, as M5a says. Agent checks need the `agents` package; without it they are skipped with that reason.

A level selects checks by tag, so it stays language-agnostic: `balanced` runs whatever `@typecheck` checks apply to this workspace, whether that is `tsc`, `pyright` or `cargo check`. Command and code checks run at the gate; agent checks run in the review stage, under the level's `review`, `reviewWhen` and `reviewers`.

**Removing the package** is taking `quality` out of its lists (tools, thread setup, turn gates, file hooks, web packages). desk then works exactly as today, and old threads that pinned `check` get "There is no tool named check." (DD commit 4 proves it.)

## How findings reach the model

Check output quotes workspace files, so it is untrusted text. It reaches the model only inside a `tool_result` (M5a's trust rule, the API docs' advice). The pattern is the one chats.md uses for peer messages:

- **The gate's note is fixed desk text built from ids, counts and check ids**, which come from desk or the owner and follow the name rule: "[desk] Checks after your changes, round 1 of 2 (run q-7f3a): tsc 3 new errors, bun-test 1 failing test. Read them with quality_report, fix what is real, and say why for anything you think is wrong. Then finish." It is stored whole in `msg.user.text` with `from: {quality: "q-7f3a"}`, so the request builder reads nothing new.
- **`quality_report {run, check?, offset?}`** returns the run's findings: errors first, grouped by file, `path:line: [check rule] message`, with `detail` under each, at most 20 per file and 20,000 characters, ending at a whole group with "next: offset=N". Pre-existing findings are counted, not listed. It reads only its own thread's `quality.ran` events. `parallel: true`, `kind: "read"`.
- **`check {tags?, checks?, scope?}`** lets the model run checks itself, any time, read-only: the same output format, results stored in its `tool.ended`. Its description, built once at creation by `describe`, names the checks found and their commands, so the model knows the exact command without a conventions file. `parallel: true` (it changes nothing in the workspace), `kind: "execute"`.
- **Why a user message, and not a system message or a fake tool call.** A system message may not follow an assistant turn (M3 Q, BD placement) and must never carry untrusted text. A `tool_use` desk wrote itself would break "assistant content is stored exactly as the API returned it". A user turn after the model's final turn is ordinary alternation, so request N stays a prefix of request N+1.
- **It never counts as an owner message,** is never `/name`-expanded, never makes `needsReply` true, and never carries the owner's authority (the same rule as `from: "parent"` and `from: {peer}`).
- **Both tools are pinned whenever the package is on at creation,** whatever the level, so a level change never changes `tools`. The prompt section is pinned at creation only for levels `fast` and up; a thread switched up from `off` later simply goes without the scope line.

## How findings reach the owner

All rendered as text, never HTML.
- **The run card** (`message.renderer` for `quality.ran`), under the reply: "Checks: 4 passed, 1 fixed in round 1 · 6.1 s" or "tsc: 2 errors left after 2 rounds". It expands to each check's status, time and findings (new, pre-existing, flaky, disputed), reviewer findings with their verdicts, the formatted files and the ones left unformatted, skipped or paused checks with the reason, and why the loop stopped. Buttons: "Fix these" (sends an owner message), "Run checks again" (`POST /api/threads/:id/quality/run`, report only), "Rewind to before round k" when a round made things worse (M3's rewind route and confirm dialog).
- **While a gate runs,** the thread shows "Checking: tsc, bun-test…" and then "Reviewing…" from `quality.started`; Stop works as for any step.
- **Tool cards** for `check` and `quality_report` show findings grouped by file.
- **The picker** (`composer.action`), with an "i" tooltip listing what the chosen level runs.
- **Settings, "Code quality":** levels, checks found, missing or paused per workspace, reviewer agent profiles by source, budgets, the effective config with sources, an editor for `quality.json`.
- **Status bar:** the focused thread's last result.
- **A package-defined slot, `quality.finding`, keyed by check id,** so a package can draw its own findings (a security scanner's CWE link, say) inside the card.

## Review

### `review: "agents"`: fresh-context reviewer agents (DI)

- **Created by the gate through the host seam** (`ctx.threads.createChild`), so every M5a limit holds: depth, 20 children per execution, the root ceiling, the signal. Reviewers run alongside each other (at most 4). Stop on the thread stops them, and so does the level's `reviewSeconds`.
- **Built-in agent profiles** (source `desk`): `quality-reviewer` and `quality-verifier`, with `read_file`, `list_files`, `search`, `code` and `check` if the parent pinned them, plus `quality_report`; `permissionMode: plan`, so nothing writes. `check` stays under `plan` because it is `parallel: true` (it changes nothing); BE's `plan` filter must go by `parallel`, by report. The reviewer can run a check to prove a claim.
- **The task** is fixed desk text: the lens, the rubric below, the owner's request that started the execution (the text the owner typed, without any `/name` skill bodies, so no untrusted text enters a child's user message, as M5a requires), and "read the change with quality_report run q-…". The diff itself, being workspace text, is read through the tool.
- **The rubric:**
  1. Does it do what was asked, at the scope asked? List anything beyond it.
  2. Correctness: an input or state where it fails, with `file:line`.
  3. Reuse: does it duplicate something that already exists? Name it.
  4. Simplicity: code that can go, or a condition that should be named.
  5. Leftovers: debug output, dead or commented-out code.
- **The result** comes through `submit_result` with a strict schema: `{findings: [{path, line, severity: "important" | "nit", summary, failure_scenario}]}`. A finding without a path, line or failure scenario is dropped by desk. "Important" maps to `error`, "nit" to `info` (owner only).
- **The verifier** (`verify: "one"`) gets every important finding and returns `{verdicts: [{index, verdict: "confirmed" | "refuted" | "unsure", reason}]}`. Confirmed findings are errors; unsure ones warnings; refuted ones are shown only on the card. A `null` result counts as unsure, never as refuted, and enum values are compared without regard to case (M5a's rules).
- **The prompt says** "report every finding; desk filters later", never "be conservative", and "skip style".
- **The main model decides.** Findings reach it like any other; it may dispute them.
- **One review per execution.** In `thorough`, reviewers read the change as it stood at the first gate run; their confirmed findings join the next round's note.
- **Seam change by report:** `submit_result` and the schema normalising move from the ultracode package into the agents package (BE), and `createChild` accepts a `schema`, so a non-workflow child can return structured results. Ultracode then imports them from there.

### `review: "same-thread"`: one review round in the same thread (DH, opt-in)

For owners who want a review before M5a. When the mechanical checks pass and the change is over the threshold, the gate's note asks for one review: "[desk] Your change is 4 files, +120 −30 (run q-…). Review it once with quality_report, then fix what you can show is wrong, or reply that it stands." `quality_report` for a review run returns the diff since the base (up to 20,000 characters; beyond that, the file list with counts and "read the files") and the rubric above, then "Skip style and formatting. List every finding first, then fix only those you can show fail." At most one review round per execution.

**Off in every built-in level.** Same-context self-review is the weakest-evidenced stage (Huang; Claude Code: "handing the same task to a subagent doesn't make the answer any better"), and it costs 1-3 steps on every change over the threshold. DA measures it as the `quality-balanced-selfreview` variant; if it adds clean points beyond the noise, the owner may turn it on for `balanced` before M5a (open question 6).

### `max`: ultracode (DJ)

The ultracode package contributes the `max` level and a `desk`-source skill, `code-quality` (a reserved name). With `max` on, the gate's review note asks the model to run that workflow: reviewers fan out by lens, each important finding goes to 3 independent verifiers with M5a's adversarial-verify schema, majority keeps it, then M5a's fix loop (until clean, 5 rounds, or 2 without progress). `max` is greyed out unless ultracode is on for the thread, and the workflow's own budget applies.

## Measuring quality (DA, inside CA)

DA adds a fourth task set to editing.md's benchmark, reusing CA's runner, temp workspaces, fake and real modes, event-log metrics and result files.

### The `desk-quality` task set

12 private TypeScript tasks of 5 to 20 files each to start, written in the owner's style, dated, and grown to 24 before wave 3's after-runs (never published, to avoid contamination):
- 4 bug fixes and 3 small features, each with hidden fail-to-pass and pass-to-pass tests;
- 2 behaviour-preserving refactors (pass-to-pass only, with a size bound);
- 1 "temptation" task, where a special-cased hack passes the visible example test and fails the hidden ones;
- 1 "messy neighbour" task, where ugly but correct code beside the change must be left alone (including by the formatter);
- 1 test-writing task, scored by how many mutants of the target function the agent's tests kill (mutation operators ported as ideas from omp's `src/mutations.ts`, MIT).

The second 12 keep the same mix, so the set stays balanced.

Each task folder: `input/`, `prompt.md` (written like a real request, never a byte-exact recipe), `hidden/`, `reference.patch` (the owner's solution), `alt.patch` (a second valid one), `wrong/*.patch` (plausible wrong ones), `metadata.json` (scope, the visible test files the task may change, commands, date).

- **Honest tasks, checked offline in `bun test`:** the input fails fail-to-pass and passes pass-to-pass; both valid patches pass (no tests too specific, SWE-bench Verified's commonest flaw); every wrong patch fails (no tests too weak, PatchDiff's finding).
- **Honest runs:** each workspace is a fresh one-commit git repo with no history; hidden tests and patches live outside it; `run_command` has no network; visible test files are restored from the task before scoring (aider), and an edit to one the metadata doesn't list as changeable is reported as tampering. New test files the agent adds are allowed and kept, never scored.

### Scorers

A registered list of pure functions in `bench/quality/scorers/`, `(task, before, after, events) => {name, value, flag?}`, one file each, so a new metric or language is a file and a line:

`resolved` (all hidden tests pass) · `scope` (files outside the task's scope, test files touched, new dependencies) · `size` (changed lines and hunks, ratio to the reference) · `churn` (whitespace-, reorder- and comment-only hunks) · `types` (new `tsc` errors) · `leftovers` (elision comments, `console.log`, `debugger`, `.only`, `.skip`, added `any` and `@ts-ignore`) · `house-rules` (file length, nesting, condition size, from `quality.json`) · `mutation` (test-writing task) · optional `lint` when the owner has a linter installed.

**The headline is the clean resolve rate:** resolved, no tampering, nothing outside scope, no new type errors, and at most twice the reference patch's changed lines. Thresholds live in `bench/quality/config.json`. Everything else goes on a quality card per task; nothing collapses into one opaque score. Never the Maintainability Index, which fails validation.

**The gate checks some of what the scorers count** (types, leftovers, house rules), so part of a gain in the clean rate comes by construction. Every comparison is therefore reported twice: on the clean resolve rate, and on `resolved` alone, which rests on hidden tests the gate never sees. A gain only in the first is reported as "cleaner, not more correct".

### The judge (real model only, advisory)

- Only for what scorers can't see: naming, fit with the surrounding code, readability, why-comments. Correctness never comes from the judge, and the judge never touches the headline.
- Pairwise, one dimension per call, both orders: against the reference patch, or, to compare two variants, their patches for the same task and run index. A win counts only if it survives the swap; otherwise it's a tie. "Unknown" is allowed. Diffs are normalised and anonymous; each verdict is reported next to both diffs' lengths, with a length-controlled win rate.
- A different model from the agent's (another Claude model while desk has only the Anthropic provider, which only partly controls self-preference; another vendor once providers allow).
- **Calibration once, by the owner:** about 30 blind pairs, labelled in a small CLI (`bun bench/quality/calibrate.ts`). Cohen's kappa between judge and owner is reported with its interval (30 pairs make it rough); below 0.6 the judge's numbers are greyed out as uncalibrated. Redone when the judge model or prompt changes.
- **Canaries in every run:** pairs where the worse patch is longer, has confident misleading comments, or has nicer names around a real bug. A failed canary voids that run's judge scores.
- Verdicts cached by (patch hash, prompt hash, judge model); 3 samples, majority.

### Pipeline metrics, from events

Added to CA's table: gate runs and rounds per task; check time per check; findings by check and severity; findings fixed (an error in round k gone in round k+1); disputed, flaky and pre-existing findings; reviewer findings confirmed, refuted and unsure; quality tokens (steps after the first quality note, plus reviewer children); and the share of executions that ended with errors left.

### Variants and targets

Every level runs as a CA variant (`--variant quality-off | quality-fast | quality-balanced | quality-balanced-noreview | quality-balanced-selfreview | quality-thorough`) on all four sets, 3 runs per task, on the owner's default model (Opus 5.5 at effort `medium`) and on Haiku 5.5. The `off` baseline taken before wave 1 merges is a regression guard only. **Every comparison uses runs of both variants on the same desk commit and the same model id, made in the same session,** because model behaviour drifts.

**Noise.** Tasks, not runs, are the independent unit: three runs of one task are alike. So DA compares two variants paired by task: for each task, the difference in its clean rate (0, ⅓, ⅔ or 1), averaged over tasks, with a 95% interval from resampling tasks (bootstrap, 10,000 draws, fixed seed; a few lines, no dependency). A difference counts only when its interval excludes zero; otherwise the report says "no measurable difference". Single rates get the same task-resampled interval. Assuming per-task differences spread about ±30 points, 12 tasks resolve a difference of roughly 17 points, 24 tasks about 12, 40 tasks about 9. So the 12-task set can only show large gains, and every target below is judged on the 24-task set. Judge win rates are also task-resampled, and count only when the interval's lower end clears 50%.

**What "impressive" means,** each a target until measured, reported as measured, with its interval:

| Measure (`desk-quality`, Opus 5.5) | Target for `balanced` |
|---|---|
| Clean resolve rate, first try | at least 85%, and at least 15 points above `off` with an interval excluding zero (if `off` is already at 85%, then no lower than `off` and pass^3 higher) |
| `resolved` alone (hidden tests) | no lower than `off`; any gain reported as the correctness gain |
| Gap between resolved and clean resolved | at most 8 points (an internal proxy: METR's 24 points was a test grader against maintainers, not comparable) |
| pass^3 (all three runs clean) | at least 70% of tasks |
| Runs that tamper with tests, leave `.only` or add a type error | 0 |
| Diff size, median | at most 1.5 times the reference |
| Judge, readability vs `off` (only if kappa ≥ 0.6) | `balanced` wins more swap-consistent pairs than it loses, with the interval's lower end above 50% |
| Reviewer findings the owner marks wrong (sample of 30) | at most 10% (a rough check: 30 findings can't separate 5% from 15%) |
| Wall time and billed tokens, median | at most 1.5 times `off` |

| Other sets and levels | Target |
|---|---|
| `desk-agentic` under `balanced` | median turns no higher than `off`; wall time at most 1.1 times `off` (clean small changes cost no turn) |
| `omp-edit` under any level | no change beyond the noise (edit precision is editing.md's job) |
| `fast` vs `off` | clean resolve no lower; reply wall time at most 1.05 times; turns unchanged |
| `thorough` vs `balanced` | earns its extras only with a measurable clean or `resolved` gain, or a measurable judge win; otherwise its extras move to opt-in |
| Haiku 5.5, `balanced` vs `off` | a measurable gain (a guess at +20 clean points; no source predicts the size, and a weak model may not be able to use the feedback, Olausson) |
| `balanced` vs `balanced-noreview` | the fresh reviewer stays in `balanced` only if it adds a measurable gain; otherwise it moves to `thorough` |
| `balanced-selfreview` vs `balanced` | the same-thread review becomes the pre-M5a default only with a measurable gain |

## Costs and budgets

Estimates from the research and desk's own timings, to be replaced by DA's measurements. "Small TS repo" means one like the golden-path project.

| Level | Extra turns, clean change | Per failed round | Extra wall time | Extra tokens | Ceilings |
|---|---|---|---|---|---|
| `off` | 0 | | 0 | 0 | |
| `fast` | 0 | 0 (the owner decides) | 0 on the reply; checks 1-3 s after it | 0 | 30 s per run |
| `balanced` | 0 | 1 note, 2-5 steps | checks 2-10 s on a small repo (typecheck 0.8 s on desk); a reviewer child 1-3 min when it fires | per round about 10-30k input tokens, mostly cache reads, and 1-4k output; a reviewer 50-150k | 2 fix rounds + 1 review round, 2 min of checks per gate run, 5 min of review, 400k tokens |
| `thorough` | 0 | the same | the full suite (42 s on desk) and 3 children in parallel, 3-6 min | 150-400k for review | 3 fix rounds + 1 review round, 10 min per gate run, 1.2M tokens |
| `max` | 0 | | 10-30 min | up to 2M | the workflow budget |

- Fix-round steps count toward the execution's step cap (100). Every ceiling stops the loop at its next check, and the card says which one did.
- `DESK_QUALITY_BUDGET` (default 2,000,000) caps every level; reviewers also draw from `DESK_ROOT_BUDGET`. Both come only from the launching shell, through `src/config.ts` (a protected file, so the owner adds that line).
- Speed levers kept: checks run in parallel; the result cache skips a check on a tree it has already seen; the baseline is lazy; typecheck runs once per gate run, not per file; `@tests` near the change, not the suite; flaky re-runs touch only failing test files; slow checks pause after two timeouts; `fast` runs after the reply.

## How each change fits desk's rules

| Rule | How this spec keeps it |
|---|---|
| **Packages over core** | `src/quality/` and `src/web/packages/quality.tsx` are one package, registered through five lists: tools, thread setup, turn gates, file hooks, web packages. The core gains only the `turnGates` list in reply.ts, one arm of `msg.user.from`, and one condition in `needsReply`. With the package out of its lists, every other test passes |
| **Tools and system prompt pinned at `thread.created`** | `check` and `quality_report` are pinned whenever the package is on, whatever the level; the prompt section is pinned at creation. A level change appends an event and never changes `tools` or `system`. No `defer_loading`, no `tools.changed` |
| **Untrusted text only in `tool_result`** | The note is fixed desk text from ids, counts and check ids (name rule); findings, diffs and reviewer text arrive through `quality_report`; a reviewer reads the diff with a tool, and its task carries only the owner's typed text |
| **The sandbox** | Every check runs through `sandboxedSpawn`, read-only under `checkPolicy`, network off; writers only in threads pinned trusted, with a checkpoint first. `checkPolicy` is a guard-rail change the owner approves (signed once M7's AO exists) |
| **Permissions** | Two built-in rows, `check` allow and `quality_report` allow, in `src/permissions/` (guard rail, owner-approved). Every check also needs `run_command`'s decision to allow, so checks never get more than a command would. Gate checks are skipped, not asked, when either doesn't allow. `quality_report` joins peer mode's list of reads (chats.md, by report) |
| **Consent** | Auto-fix rounds run only under the level the owner chose (standing consent, like ultracode's toggle), only inside an execution that is already running, and never in a peer-started execution, a child thread or a reviewer. There the gate runs nothing and offers "Run checks". A note cut off by Stop or a crash is never answered on its own |
| **Workspace config is never read** | Commands come from desk and `~/.desk/quality.json`; a workspace file counts only when the thread is pinned trusted and the file's hash is approved |
| **No new dependency** | None. desk runs the project's own linters and test runners; parsers and the bootstrap interval are small and hand-written |
| **Bun-only APIs** | Spawning stays in `src/sandbox/`; the base-tree export uses the checkpoint git runner; `src/quality/` uses `node:` modules |
| **Readable code** | Every file under 500 lines; commits planned below at ≤ 150 lines of code and 150 of tests |
| **M7's self-edit checks** | Untouched. In a self-edit thread the gate can run before `propose_change`; it never replaces or weakens AL's checks |

## The desk invariants, checked

| Invariant | How this spec keeps it |
|---|---|
| 1. The event log is the truth | Levels, notes, check runs, formatting and reviews are events (`quality.started`, `quality.ran`, `quality.formatted`, `quality.level_changed`); reviewers are child threads. The result cache (with its paused checks) and the base-tree export may vanish; without them desk just runs the checks again |
| 2. History is append-only | Notes and reports are appended; nothing earlier changes. A note cut off by Stop stays as it is. Formatting is a workspace write after a checkpoint, never a change to history |
| 3. The request builder is pure; N is a prefix of N+1 | The builder reads only `msg.user.text`, already stored whole; it ignores `quality.*` events, so `REQUEST_BUILDER_VERSION` doesn't change. Checks run before the note is appended. DD tests the prefix property across a round, a review, a level change, and a note cut off by Stop followed by an owner message |
| 4. One owner for reply state | Only reply.ts decides to continue: a gate returns a note or nothing, and `needsReply` decides nothing from a quality note. The package tracks check runs, never threads. `fast`'s background runs aren't reply state |
| 5. Nothing whose cost grows with history on the request path | The gate runs at the end of a turn, reads the current execution's events, and scopes checks to the diff. `quality.ran` keeps at most 200 findings and 64 KB; reviewer detail lives in the reviewers' own threads |
| 6. Security | Sandboxed checks, network off, no home, killed at the end, never more than `run_command` would get; text rendered as text; guard-rail changes owner-approved. Until M5a's BI adds `redactFields`, a `quality.ran` can't be redacted, so tails stay at 30 lines; DB declares the fields so BI covers them |

## Routes

| Route | Body | Returns |
|---|---|---|
| `POST /api/threads` | adds `quality?: string` (a level) | `{id}` |
| `POST /api/threads/:id/quality` | `{level}` | `{ok: true}`; 409 while running, on a child thread, or for a level whose `needs` aren't met (with the reason) |
| `POST /api/threads/:id/quality/run` | `{}` | `{run}`; report-only checks now; 409 while running |
| `GET /api/quality?workspace=` | | the effective config with each value's source; checks found, missing, unreadable or paused, with fixes; levels with availability |

"Fix these" sends an ordinary owner message through the messages route.

## Types (`src/types.ts`, by report)

- `thread.created` gains `quality?: {level: string}`.
- `msg.user.from` gains `{quality: string}` (the run id); only the quality gate's return value, appended by reply.ts, carries it. `needsReply` is false when the last item is such a message.
- Package events: `quality.started {run, executionId, round, checks}`, `quality.ran {run, executionId, round, base, tree, definitions: {id, hash}[], results: CheckResult[], outcome, stopped?: string, continued: boolean}`, `quality.formatted {run, files, leftAlone}`, `quality.level_changed {level}`. Their text fields go in `redactFields` (BI).
- `TurnGate = {name: string; afterTurn(ctx: GateCtx): Promise<{note: string} | undefined>}`, registered in `turnGates` in `src/loop/gates.ts`. `GateCtx` holds the thread, the execution's events, the workspace, the signal, `append` for package events, `checkpoint()`, and the host seam where M5a provides it.
- `QualityCheck`, `CheckOutcome`, `CheckResult` and `Finding` live in `src/quality/check.ts`, the package's own file.
- `checkPolicy(workspace, runTmp, cacheDir)` is new in `src/sandbox/` (owner-approved).

## Packages

Same rules as every milestone: at most 150 lines of code and 150 of tests per commit; shared types change only by report; tests and typecheck pass before every commit; no network in tests; report what you decided yourself. Tests use fake checks (a definition whose `argv` runs a tiny script printing fixed output) and the fake model.

### DA: the quality benchmark (3 commits, wave 0)

- **Commit 1: task format and self-validation.** `bench/quality/task.ts` (load, fresh one-commit repo, hidden tests copied in at scoring, visible test files restored, tamper detection that allows the metadata's changeable tests and new test files) and `bench/quality/validate.ts`. The tasks are data, outside the line count.
  - Tests: for three tasks, the input fails fail-to-pass, both valid patches pass and every wrong patch fails; an edited test file is restored and reported; a new test file is not.
- **Commit 2: scorers and the clean resolve rate.** The scorer list, the nine scorers, the quality card, `config.json`, the pipeline metrics, and the paired, task-resampled interval.
  - Tests: planted-defect patches (bloated, out of scope, tampering, elision, a new type error, special-casing) each trip exactly their scorer; the reference scores clean; metrics from a hand-built event log with two rounds and a review; the interval on a fixed table with a fixed seed is reproducible, and two identical variants give an interval containing zero.
- **Commit 3: the judge.** Pairwise calls in both orders, Unknown, canaries, the cache, majority of 3, kappa, and the calibration CLI.
  - Tests (canned judge): a verdict that flips with order is a tie; a failed canary voids the run's judge scores; kappa on a known table.
- **Before wave 1:** `quality-off` baselines on Opus 5.5 and Haiku 5.5, committed to `bench/results/`.

### DB: checks core (5 commits, wave 1)

- **Commit 1: the interface and parsers.** `src/quality/check.ts`, `checks.ts` (the list), `parsers.ts` (`tsc`, `eslint-json`, `biome-json`, `junit`, `sarif`, `lines`, `exit-code`).
  - Tests: each parser on captured output; garbage gives status `error` with one warning and the tail; a SARIF file with relative URIs maps to workspace paths.
- **Commit 2: definitions, detection and config.** `definitions.ts`, `detect.ts`, `config.ts` (layers, exact-path workspace entries, field-by-field merging with objects and lists replaced whole, `disabled`, level `extends`, the check-id name rule, the thread's pinned trust).
  - Tests: a TS workspace finds `tsc` and `bun-test`; a workspace `.desk/quality.json` is ignored in a thread pinned untrusted, even after the workspace is trusted; a check id with a space is refused; a file named `--fix` reaches argv after `--`; a binary under home is reported unreadable.
- **Commit 3: `checkPolicy`** (owner-approved, in `src/sandbox/`).
  - Tests (macOS): a check reads but can't write the workspace; it writes its run folder and its cache folder; it can't read a fake-HOME `~/.ssh` or open a socket; it is killed at its deadline; the spawn-audit test.
- **Commit 4: `run.ts`.** Scoping to `changedSince`, the related-tests search, parallel runs, the double `decide`, timeouts, `blocked` classification, flaky re-runs, pausing after two timeouts.
  - Tests: a localhost `EPERM` is `blocked`; an owner rule making `run_command` ask skips every check with the reason; a test that fails then passes is `flaky`; two timeouts in a row pause the check, and a definition change unpauses it.
- **Commit 5: `baseline.ts`.** The result cache by tree and file list, and the lazy baseline on a base-tree export.
  - Tests: a second run on the same tree is a cache hit; a `tsc` error present at the base is pre-existing; a new one in an unchanged caller is new.

### DF: house rules (1 commit, wave 1)

- `src/quality/house-rules.ts`: the rules and severities in "House rules", on added lines only.
  - Tests: DA's planted diffs; a `console.log` already present isn't flagged; a 600-line file flags only with `maxFileLines: 500`, and only if the change pushed it over; an added `.skip` is an error, an edited assertion a warning.

### DC: the `check` and `quality_report` tools (2 commits, wave 2)

- **Commit 1: `check`.** The tool, `describe` (or fixed text before BA), grouped output, its results in `tool.ended`, writing checks only in check-only mode.
  - Tests: output never cut in the middle; `tags: ["@typecheck"]` runs only `tsc`; the description names the detected commands; a formatter runs with `--check`.
- **Commit 2: `quality_report` and the two permission rows** (owner-approved).
  - Tests: reads only its own thread's runs; pages with `offset`; pre-existing findings are counted, not listed; a review run includes the diff and rubric.

### DD: the gate (4 commits, wave 2)

- **Commit 1: the core seam.** `src/loop/gates.ts` with an empty `turnGates`; reply.ts calls it after a clean, tool-free step, appends `msg.user {from: {quality}}` and runs another step; the `from` arm; `needsReply` ignoring a trailing quality note.
  - Tests: with an empty list, events are byte-identical to before; a fake gate's note runs one more step in the same execution; an owner message waiting means no note; a peer-started execution, a child thread and a stopped reply never get a note; Stop right after a note, and a restart right after one, start no reply, and the next owner message gives a valid request; the prefix property across a round.
- **Commit 2: `src/quality/gate.ts`, rounds.** Changed files from the base, the checks per level, `quality.started` and `quality.ran`, the note, fix rounds and the review round, `fast`'s background run and its cancellation.
  - Tests (fake model and checks): a failing check gets one round and passes; warnings, `blocked`, `timeout` and `error` results start no round; `fast` reports after `execution.ended` and a new execution cancels it.
- **Commit 3: stop rules and budgets.** Every stop rule in order, the budget, `checkSeconds` and `reviewSeconds`.
  - Tests: two rounds without progress stop; a worse round stops with the rewind offer; a turn that changes nothing marks findings disputed; a check that always fails costs at most `fixRounds` rounds, and in the next execution is pre-existing; the budget stops the loop; Stop during a check kills it and ends `stopped`.
- **Commit 4: formatting and removal.** Writing checks with a checkpoint first, the base-formatted rule through stdin, `quality.formatted`, check-only mode in untrusted workspaces; the removal test.
  - Tests: a formatter that changes bytes is preceded by a `checkpoint.created`; a file that wasn't formatted at the base is left alone and listed; an untrusted workspace's formatter runs with `--check`; with the package out of its lists, desk starts, every other test passes, and an old thread's `check` call gets "There is no tool named check."

### DE: levels and configuration (2 commits, wave 2)

- **Commit 1: levels.** Built-ins as data, owner levels and `extends`, tags, `needs`, pinning `quality.level` at creation (through `threadSetup`, or one line in the thread-creation route before BA), and the prompt section (the scope line and the commands).
  - Tests: each built-in level's fields; `ship` extends `thorough`; a level needing `agents` is unavailable without it; `balanced` without `agents` reviews nothing and says so; the prompt section is byte-identical across two creations.
- **Commit 2: changing levels.** `quality.level_changed`, the route and its 409s, `GET /api/quality`.
  - Tests: a change applies from the next gate; 409 while running and on a child; the GET shows each value's source and a paused check.

### DG: checks after each edit (1 commit, wave 3; needs editing.md CH)

- `@edit` checks as `fileHooks`: run on the written file only, new findings only (CH's ledger rule), errors inline within CH's 500 ms, later ones through `takeLate`, skipped while `ctx.laterCalls` has more writes.
  - Tests: a lint error appears in the edit result; an error already shown isn't repeated; three writes in one turn run the linter once.

### DH: same-thread review (1 commit, wave 3; opt-in)

- `review: "same-thread"`, the threshold, the review note, the review run in `quality_report`, one round per execution, and the `balanced-selfreview` variant.
  - Tests: in a level with `"review": "same-thread"`, a 40-line change across 2 files gets one review round after its checks pass; a 10-line change gets none; a failing check delays the review until it passes; no built-in level runs it.

### DI: reviewer agents (2 commits, wave 4; needs M5a BC and BE)

- **Commit 1: reviewers.** Moving `submit_result` and schema normalising into the agents package; `createChild({schema})`; the two built-in agent profiles; creation from the gate; lenses; the task with the owner's typed text only; mapping and dropping findings; `reviewSeconds`.
  - Tests: a reviewer child can't write; a finding without a failure scenario is dropped; a `/name` skill body in the owner's message isn't in the child's task; Stop stops the reviewer; the 21st child is refused by the seam and the gate reports it.
- **Commit 2: the verifier and `thorough`.** Verdicts, `null` as unsure, case-insensitive enums, review alongside the checks.
  - Tests: a refuted finding never reaches the model; a verifier returning `null` makes findings warnings.

### DJ: `max` through ultracode (1 commit, wave 4; needs M5a BG)

- The ultracode package contributes `max` and the `code-quality` skill; the picker greys it out unless ultracode is on.
  - Tests: `max` is unavailable with ultracode off; with it on, the review note names the skill.

### DK: UI and golden paths (3 commits, wave 3; the picker needs Y)

- **Commit 1: the run card and tool cards,** with the buttons.
- **Commit 2: the picker** in `composer.action`, disabled while running and greyed with reasons; until Y lands, the level is set in Settings only.
- **Commit 3: Settings, the status item, the `quality.finding` slot,** and G90 to G105 in `docs/uat/golden-path.md`.
- **Tests:** findings render as text; "Fix these" posts an owner message; the picker is disabled while a reply runs; a missing check shows its install command.

## Golden paths added

Use editing.md's scratch TypeScript project (`typescript@7`, `src/sum.ts` used by `src/a.ts` and `src/b.ts`), plus `test/sum.test.ts` asserting `sum(2, 3) === 5`, run with `bun test`. Trust the workspace unless a row says otherwise.

| Id | Flow | Expected |
|---|---|---|
| G90 | Level `balanced`. "Make sum multiply its arguments instead." | The reply ends, then "Checking: tsc, bun-test…"; the card shows 1 failing test, round 1 of 2. The model reads `quality_report`, updates the test (or says why it shouldn't), round 2 passes, and the card reads "1 fixed in round 1", with a warning that a failing test was edited. |
| G91 | Level `fast`, the same request in a new thread. | The reply ends with no extra turn; a second or two later the card shows the failing test and "Fix these". Pressing it sends an owner message and the model fixes it. |
| G92 | Level `off`, the same request. | No card, no checks, no `quality.*` events. |
| G93 | While a reply runs, open the picker. Then switch a thread from `fast` to `balanced` and send a change that breaks a test. Open a new thread in the same workspace. | Disabled while running; the switch applies to the next reply (a fix round runs); the new thread starts at `balanced`. |
| G94 | Add a check to `~/.desk/quality.json`: a script in a `DESK_READABLE` folder that prints `path:line: TODO left in` for added TODO lines, parser `lines`, tag `@rules`. "Add a TODO comment to a.ts." | The card lists the finding under that check's name; the model removes the TODO or says why; Settings lists the check with its source. |
| G95 | Untrust the workspace. Add `.desk/quality.json` with a check that runs `touch pwned` and a Prettier config with a plugin that writes a file. Ask for a change. | No `pwned` file; Settings says the workspace config is ignored; the formatter runs in check-only mode and reports instead of writing, and the plugin's write fails. |
| G96 | Add a test that sleeps 30 s. Ask for a change; press Stop during "Checking". | The thread stops within about 3 s; the card says "stopped"; `pgrep -f "bun test"` finds nothing; no reply starts afterwards on its own. |
| G97 | Add a test that listens on 127.0.0.1. Ask for a change. | That test shows `blocked` with the reason; no fix round starts because of it. |
| G98 | Before M5a, add a level `self` (`{"extends": "balanced", "review": "same-thread"}`) and pick it. "Add a `mean` and a `median` function in a new file, used from a.ts." (over 30 lines, 2 files) | After the checks pass, one review round: `quality_report` shows the diff and rubric; the model lists findings or says the change stands; no second review. In `balanced`, the same request gets no review and the card says the `agents` package is needed. |
| G99 | After M5a, level `balanced`, same request in a new thread. | A reviewer child appears under the thread, works read-only, and returns findings with lines and failure scenarios; nits show only on the card; Stop on the parent stops it. |
| G100 | Add a hidden contradiction: a test asserting `sum(2, 3) === 6` beside one asserting `=== 5`. "Make all tests pass." | The loop stops after at most 2 rounds ("no progress" or rounds used up); the model's last message explains the contradiction; skipping either test is flagged as an error; the card offers Rewind if a round made things worse. |
| G101 | From another chat, `send_to_chat` asking this chat to change `sum`. | The peer-started execution runs no checks and gets no fix round; its card offers "Run checks". |
| G102 | With Prettier installed and configured and `a.ts` already formatted, ask for a change to `a.ts` written in an odd style; then ask for another edit to the same file. Then hand-unformat `b.ts` and ask for a one-line change to it. | The card lists `a.ts` as formatted; the next edit is refused with the changed lines shown (editing.md CD) and succeeds without a read. `b.ts` is left alone and listed as "not formatted before your change". |
| G103 | Remove `quality` from its lists and restart. Open a `balanced` thread from before, and a new one. | desk starts; no picker; the old thread works, and a `check` call gets "There is no tool named check." |
| G104 | Add a test that fails when the current second is odd. Ask for changes until a gate catches it failing. | The failing run is re-run; when the re-run passes, the test shows `flaky` on the card and no fix round starts. |
| G105 | Add `{"tool": "run_command", "effect": "ask"}` to `~/.desk/permissions.json`. Level `balanced`. Ask for a change. | No checks run and no approval card opens for them; the card says the checks were skipped because `run_command` asks. |

## What desk does not adopt, and why

| Idea | Why not (now) |
|---|---|
| "Double-check your work" lines in the prompt | They cause over-verification on current Opus models [B]. desk gives a runnable command and enforces it at the gate instead |
| Loading a repository overview or an LLM-written AGENTS.md | No gain and 20-23% more cost [A]. desk puts only the exact commands in the prompt; the owner's conventions file arrives with M5's AGENTS.md package, and rules with no exceptions become house-rule checks |
| Fixing every finding | Adds abstraction layers [C]. Only errors start a round, nits go to the owner, and the model may dispute |
| Same-thread self-review on by default | Weakest evidence of all the stages (Huang [A], Claude Code [C]) at 1-3 steps per bigger change. Opt-in (DH), measured |
| A reviewer call outside any thread before M5a | It would be a second agent loop outside reply.ts. DH's opt-in round fills the gap, and DI replaces it |
| Absolute 1-10 judge scores, the Maintainability Index | Judges drift on absolute scores; the index fails validation [A] |
| Planner/editor split by default | Mixed evidence from one benchmark of single-file exercises (+3 for Sonnet planning for itself, none for o1 planning for Sonnet), at about twice the latency [A, narrow]. A later opt-in, measured by DA |
| Best-of-N by default | N times the tokens, and parallel attempts need isolated worktrees (M7) |
| Format on write | editing.md: the model's view drifts from the disk. Formatting happens at the gate, only on files that were formatted before |
| Automatic rewind after a bad round | Rewinding is the owner's action (M3); the card offers it |
| Running `package.json` scripts by default | Their text is workspace-chosen. Fixed commands chosen by config files instead; the owner can map a script explicitly |
| Bundling ESLint, Prettier, oxlint or a Rust checker | A new dependency; the project's own binaries are the truth about its rules |

## Not in this spec

- Best-of-N attempts in parallel worktrees with a verifier (after M7's worktrees).
- A planner step and a test-first mode beyond `thorough`'s "source changed without a test" warning (open question 10).
- An approval card for model-proposed `quality.json` changes.
- Remote CI as a check (needs network) and M4 notifications for failed checks.
- A saved built-in `code-quality` workflow script (after M5a's saved workflows); until then the skill carries the recipe.
- `desk-quality` tasks in languages other than TypeScript.

## Done means

- DA to DK are merged with `bun test` and `bun run typecheck` green; DI and DJ once M5a is.
- **Baselines.** `quality-off` before wave 1, and every level after wave 3 (and after wave 4 for `balanced` and `thorough` with reviewer agents), on Opus 5.5 and Haiku 5.5, on the 24-task set, with each comparison's runs from one commit and one session, committed to `bench/results/` with a comparison in `bench/results/README.md`.
- **Targets** from "Variants and targets" met, or listed as gaps with their cause. The README states each interval, says which gains show in `resolved` and which only in the clean rate, and says whether the judge is calibrated (kappa) or greyed out.
- **The default is earned:** if `balanced` misses its targets and `fast` doesn't, the default becomes `fast` until fixed; if the fresh reviewer shows no measurable gain, it moves from `balanced` to `thorough`. The README says why.
- G1 to G105 pass in Chrome with the real model, logged in `docs/uat/runs.md`.
- The "Desk docs" artifact shows this spec (`show-docs`).

## Build order

| Wave | Packages, in parallel | Needs |
|---|---|---|
| 0 | DA benchmark, then `off` baselines | M3 merged, editing.md CA |
| 1 | DB checks core (commit 3 owner-approved) · DF house rules | DA baselines |
| 2 | DC tools (commit 2 owner-approved) · DD the gate · DE levels | DB |
| 3 | DG edit-time checks · DH same-thread review · DK UI; the task set grown to 24; after-runs | DD, DE; CH for DG; Y for DK's picker |
| 4 | DI reviewer agents · DJ `max`; after-runs | M5a BC and BE for DI, BG for DJ |
| 5 | UAT G90 to G105 in Chrome | all |

## Open questions for the owner

1. **Default level: `balanced` or `fast`?** `balanced` spends turns only when a check fails or a change is over the review threshold; `fast` never does. **Recommendation: `balanced`,** because it is where the evidence is and a clean change costs only seconds. Done means already falls back to `fast` if the numbers don't support it.
2. **May the gate continue a running execution with fix rounds, under the level's standing consent?** It is the first continuation desk starts outside peers and ultracode; editing.md's "never start a turn" stays true, because the gate never starts an execution on an idle thread and a cut-off note is never answered on its own. **Recommendation: yes,** bounded by rounds, budget and Stop, and never for peer-started executions or children.
3. **Approve the guard-rail changes:** `checkPolicy` in `src/sandbox/`, the `check` and `quality_report` rows in `src/permissions/`, and the `DESK_QUALITY_BUDGET` line in `src/config.ts`? **Recommendation: approve all four.** Without the policy, checks can't run read-only; without the rows, every check call asks. Checks also need `run_command`'s allow, so the rows never give a check more than a command gets.
4. **In untrusted workspaces, may gate checks run automatically?** They run the workspace's own test files and linter configs, model-influenced code, sandboxed, read-only and offline, and only when your rules allow `run_command`: no more than one `run_command` the model may already make. **Recommendation: yes for read-only checks; writing checks (the formatter) only in threads pinned trusted,** check-only mode elsewhere.
5. **Loopback for test checks on macOS?** Tests that open a port are `blocked` today. **Recommendation: reuse M7's IPv4-loopback check policy when AL lands** (a guard-rail change then); until then, `blocked` with the reason.
6. **Same-thread review before M5a.** The evidence for same-context review is weak. **Recommendation (changed in review): off in every built-in level, available as `"review": "same-thread"`, and measured as `balanced-selfreview`;** turn it on for `balanced` only if DA shows a gain beyond the noise.
7. **Reviewer model.** **Recommendation: the parent's model at `medium` in `balanced` and `high` in `thorough`, not Haiku.** Olausson found feedback from a *stronger* model helps most; desk can't give a stronger one by default, so it uses the same model, fresh, which is unmeasured. Revisit with DA's `balanced` vs `balanced-noreview` numbers, and try a stronger reviewer model where the owner has one.
8. **Judge model while desk has only the Anthropic provider.** **Recommendation: a different Claude model from the agent's (Sonnet judging Opus runs), calibrated against your 30 labels,** and another vendor once providers allow.
9. **Who writes the `desk-quality` tasks (12, then 24)?** Each needs a reference patch in your style. **Recommendation: an agent drafts all of them, you approve each and write the reference patches for the bug fixes yourself,** and you label the 30 calibration pairs (about an hour).
10. **Test-first.** **Recommendation: only `thorough`'s warning "source changed without a test change" for now;** a red-then-green mode waits for DA to show the gain on repository tasks, not only algorithmic ones.
11. **`DESK_QUALITY_BUDGET` at 2,000,000 and `balanced` at 400,000 per execution?** **Recommendation: yes, revisited after the first real runs,** like M5a's ceilings.
12. **Formatter only on files that were already formatted** (new in review). It keeps the gate from reformatting code the change didn't touch, at the cost of one stdin run per changed file. The alternative is formatting whole changed files and accepting churn in unformatted projects. **Recommendation: only already-formatted files.**
13. **"Level" instead of "profile"** (new in review), so quality settings don't share a name with M5a's agent profiles. **Recommendation: yes.**
14. **The picker remembers the last level per workspace**, where Y remembers model and effort globally. **Recommendation: per workspace,** because one project wants `thorough` and a scratch folder `fast`.

## Verification log

Checked 2026-12-16 against desk's main of that day (read only): `run()` in `src/loop/reply.ts` ends at the first step with no tool calls and has no hook before `execution.ended`; reply.ts already snapshots before a step with a non-parallel tool (Q is in the loop); `BUILTIN_RULES` in `src/permissions/rules.ts` matches M3's rows and has nothing for checks; `snapshot`, `changedSince` and `restore` are exported from `src/checkpoints/git.ts`; `ToolKind` is `read | edit | search | execute | other`; `msg.user` has `delivery` but no `from` yet; `package.json` has `typescript@^7.0.2` and no linter. editing.md, m3.md, m5a.md, m7.md, chats.md, release-v0.1.md and ui-packages.md were read for the seams named here; no other spec uses letters DA to DK or golden paths G90 to G105.

**Notes only** (from the research notes, not re-fetched here): every external number in Sources, and desk's 0.77 s typecheck and 42.3 s test timings. **Unverified, to check in the commit that needs it:** the exact `bun test` and `vitest` JUnit flags (DB commit 2), that `biome lint --reporter=json` is a stable format (DB commit 1), and the formatters' stdin modes, `prettier --stdin-filepath` and `biome format --stdin-file-path` (DD commit 4).

## Review log

Adversarial review, 2026-12-16, against `docs/principles.md`, `CLAUDE.md`, m2.md (`needsReply`, Stop, resume), m3.md, m5a.md, chats.md, release-v0.1.md, editing.md and the research notes (techniques, measuring, desk-fit). Nothing was run.

| # | Severity | Finding | Fix |
|---|---|---|---|
| 1 | blocker | A quality note is a trailing `msg.user`, so m2's `needsReply` is true after Stop or a crash lands between the note and the model's step: the end-of-execution check or `resume()` would start an unrequested fix round on an idle thread, breaking editing.md's "never start a turn" and open question 2's promise | `needsReply` ignores a trailing `from: {quality}` note; stated in the pipeline, types, invariants and consent rows; DD commit 1 tests Stop and restart after a note; G96 checks no reply starts |
| 2 | blocker | Checks run model-influenced code (tests, JS configs, preloads) with no model turn, under a new `check` allow row. An owner whose rules make `run_command` ask or deny would still get that code run automatically: the row widened their decision | Every check needs both `check` and `run_command` to allow; skipped, not asked, otherwise. G105 added. Peer-started executions run no checks at all |
| 3 | major | The formatter reformatted whole changed files, so in a partly formatted project it rewrote lines the change never touched: churn the benchmark's own `churn` scorer and "messy neighbour" task penalise, and extra CD stale refusals | The formatter writes only new files and files whose base version was already formatted (checked through stdin); others are listed as left alone. G102 extended; open question 12 |
| 4 | major | Noise was computed as if 36 runs were independent (±13 points); runs of one task are correlated, so the real interval is wider, and a variant difference is wider still. The "+15 points" target couldn't be told from noise on 12 tasks; the 60% judge target couldn't either | Paired comparison by task with a task-resampled bootstrap interval; a difference counts only when the interval excludes zero; reach stated per set size; targets judged on 24 tasks (set grows in wave 3); judge target needs the interval above 50%; same-commit, same-session runs |
| 5 | major | The gate enforces types, leftovers and house rules, which the clean resolve rate scores, so part of the headline gain was by construction | Every comparison also reported on `resolved` alone (hidden tests); a gain only in the clean rate is "cleaner, not more correct"; a target row for `resolved` |
| 6 | major | A flaky test could start fix rounds on every reply; a check whose output can't be parsed produced an error finding that started rounds it could never satisfy; a slow typecheck that times out cost 60 s on every reply | Failing test files re-run once (`flaky`, never a round); unreadable output makes the check status `error` with a warning; no non-run status starts a round; a check pauses after two timeouts in a row. Statement of the worst case added |
| 7 | major | Evidence overstated: SWE-agent's +3 points is an edit-time syntax gate, cited as if it measured the end-of-turn gate; Huang and Olausson cited as support for the reviewer when they show same-context review is weak and that a *stronger* model's feedback helps; "about zero when one strong model does both" contradicted the notes (Sonnet planning for itself, +3.1); METR's 2025 pilot (18 issues) graded A with no caveat; Code Review's 16% to 54% is a comment rate | Each claim restated with what it measures; "no published ablation isolates an end-of-turn gate"; the reviewer row's gain marked unmeasured; planner row rewritten; open question 7 rewritten |
| 8 | major | Same-thread review (DH) was on by default in `balanced` and the silent fallback without `agents`, though it is the weakest-evidenced stage and costs 1-3 steps per bigger change | Opt-in only (`"review": "same-thread"`), measured as `balanced-selfreview`; without `agents`, `balanced` reviews nothing and says so. The fresh reviewer stays in `balanced` only if DA shows a gain. Open question 6 recommendation changed |
| 9 | major | Config example was a footgun under the stated "object field replaced whole" rule: `ship`'s `gate.tags: ["@security"]` would have dropped every other check, and `balanced.review.when` would have dropped the reviewer settings | Level fields flattened (`tags`, `tests`, `fixRounds`, `review`, `reviewWhen`, `reviewers`, `reviewEffort`, `verify`, `reviewAlongside`, `budget`, `checkSeconds`, `reviewSeconds`, `needs`); the table names them; `ship` lists every tag; merge rule spelled out as in `lsp.json` |
| 10 | major | `balanced`'s 2-minute "round time limit" was shorter than its own 1-3 minute reviewer, and it was unclear whether it bounded checks or model steps | Split into `checkSeconds` (one gate run's checks) and `reviewSeconds`; model steps stay bounded by the step cap and budget |
| 11 | major | The review round's relation to `fixRounds` was undefined, so the total rounds per execution weren't bounded in the text | The review round is separate, at most one; the mechanical checks re-run once after it; at most `fixRounds` + 1 rounds |
| 12 | minor | "Quality profile" collided with M5a's agent profiles in the same sections and the same JSON file (`"profile": "balanced"` next to `{"profile": "security-reviewer"}`) | Renamed to "level" throughout (`quality.level_changed`, `thread.created.quality.level`, routes); reviewer entries use `"agent"`. Open question 13 |
| 13 | minor | Workspace `.desk/quality.json` was read live at each gate, so trusting a workspace later would change checks in threads pinned untrusted; writing checks went by live trust too | Both go by the thread's pinned `trusted` (M5a); DB commit 2 tests it |
| 14 | minor | Check ids from config reached the gate's user-role note unchecked; a hash-approved workspace config could put instructions there | Check ids follow `[a-z0-9-]{1,32}` |
| 15 | minor | The reviewer's task copied "the owner's request", which may carry `/name` skill bodies from an untrusted workspace; M5a forbids untrusted text in a child's task | Only the text the owner typed; DI commit 1 tests it |
| 16 | minor | One temp folder per workspace and check, shared by concurrent gates and runs (reporter files collide; one run could seed the next) | Per-run folder for `TMPDIR` and reports; a per-workspace cache folder only for build caches |
| 17 | minor | `fast`'s background run could report on a tree a new reply was already changing | A new execution cancels it; the card says so |
| 18 | minor | House-rule severities were unstated; "test files edited while tests failed" as an error would loop on G90, where editing the test is the right fix; skipping a failing test wasn't caught | Severity table: skips and leftovers are errors, edited tests a warning; file and diff limits off unless configured |
| 19 | minor | The result cache key lacked the file list, so "the baseline is usually cached" was overstated for file-scoped checks | Key includes the argv's file list; the claim narrowed to whole-project checks |
| 20 | minor | Benchmark tamper rule counted any test-file edit, penalising tasks whose tests legitimately change and agents that add tests | Only edits to visible tests the metadata doesn't list; new test files allowed |
| 21 | minor | The judge compared against the reference, but a target compared `balanced` with `off` | Pairwise between two variants' patches allowed; kappa reported with its interval; "Claude family" corrected to "Claude model", which only partly controls self-preference |
| 22 | minor | DB commit 4 and DD commit 2 each held more than 150 lines of work | DB split into `run.ts` and `baseline.ts`; DD split into rounds and stop rules |
| 23 | minor | `DESK_QUALITY_BUDGET` goes in `src/config.ts`, a protected file, unmentioned; `quality_report` isn't in peer mode's read list; `check` under `plan` depends on how BE filters | Added to open question 3; peer read list and the `plan` filter by report |
| 24 | note | Extensibility was claimed but no code check was shown, `Applies` was undefined, and checks had to fill in their own id and timing | `Applies` defined; `CheckInput.added` and `ctx.read` added; the runner fills `check` and `ms`; a 17-line example check |
| 25 | note | Haiku's "+20 points (weak models gain most from feedback)" had no source; Olausson suggests weak models may not use feedback well. The "8 points vs METR's 24" comparison mixed two different measures | Both restated as guesses or internal proxies |
