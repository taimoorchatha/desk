# Pool spec: many agents on one machine, aware of it, and a pool of servers

The owner (2026-12-17): "i don't want to compromise on multiple work agents" … "it's testing code that costs a lot" … "maybe we shoudl queue up builds." … "what if we have a single machine, the one we are on, how would we handle that?" … "we should have each agent be smart enough about how much cpu/memory it's using so we don't ruin the performance of the machine. if they want to increase the number of cores a test suite or a build works on, that can be configurable." … "the desk should let the user know if it's taking up a lot of cpu, through some sort of indication." … "how will we handle the pool of servers?"

Goal: run as many chats at once as you like. Thinking costs tokens, not your machine, so desk never limits it. Builds, tests and installs are what cost the machine, so those take turns. Each one waits for a slot, runs with a budget of cores and memory sized to the machine, and tells the model what it used. Every command runs below your own apps, and two cores stay yours. desk watches memory, heat and power. It runs fewer builds when the machine is strained and more when it's idle, and a meter that's always on screen says why. When one machine isn't enough, a test run or a whole chat can overflow to a stopped server. The server starts when needed and stops when idle, within a daily spend cap you set.

The honest limits:
- **macOS has no hard caps.** desk doesn't cap a command's CPU there. Without root, the only way is to stop and continue its processes in turn, as cpulimit does, and that stalls their timers, I/O and network too (open question 14). desk lowers the command's priority, sets the jobs variables tools read, counts slots, and stops a command that runs away with memory, up to one 2 s sample late. Only Linux gets hard caps.
- **On macOS a process can slip out of its command.** The watch follows a command's session and the children of what it has seen. A daemon that calls `setsid` and whose parent exits between two 2 s samples, as build daemons such as Nx's and Bazel's server can, is never seen: it isn't counted, the memory stop misses it, and it outlives the command. Activity lists the processes the watch saw that outlive their command.
- **The classifier reads only the command's text,** which the model writes. A build hidden in `./ci.sh` runs as light, and one in a script named `start` as a service, since desk never opens `package.json`. So the class decides only whether a command waits for a slot, never whether it has a budget. Light commands and services get the default one. Linux caps them at it, and on both systems one that keeps 2 cores busy for 10 s counts against the slots from then on.
- **On macOS a command can use more than its budget.** A `-j16` or `--maxWorkers=16` in the command, or a worker count in a repo file the model can write (`jest.config`'s `maxWorkers`, pytest's `addopts = -n 16`, `gradle.properties`), beats every jobs variable, and nothing caps the CPU. After 10 s desk counts such a command at what it uses, so new grants wait, but the commands already running go on.
- **Some tools get no jobs variable from desk.** Jest, Vitest, Gradle and `bun test --parallel` read none. GNU make and Maven have one, but it would turn their one-job-at-a-time default parallel. They follow the budget only if the model passes their flag. desk tells the model the flags, and the result says when a command went over.
- **Docker escapes the caps.** `docker build` runs inside Docker's own daemon, outside desk's caps.

Status: **part of this spec is in v0.1, and part of that is built.** On 2026-12-17 the owner moved the usage cut into v0.1 (below). Everything else is built right after v0.1. Package letters run from **QA** to **QT**, skipping QQ. Golden paths run from **G320** to **G350**. G313 to G319 are left free after G300 to G312, which providers.md's update reserves on a branch not yet merged.

## In v0.1: the usage cut

The owner (2026-12-17) moved into v0.1 the part that shows what the machine is doing and what desk uses, with no queue: QF1, QF2, QG1, QI1, QI2 (cut), QJ1, QJ2, QK1, QK2, QL and QE1. `docs/spec/v0.1-plan.md`, "Pool usage cut", has the rows and the wave. State on main on 2026-12-18, once QI2, QK1, QK2 and QL were built:

| Package | In v0.1 | State |
|---|---|---|
| QF1, QF2 | the probe and the 2 s sampler | built |
| QG1 | the macOS sampling of each command's processes, and the memory stop | built |
| QE1 | `nice -n 10` on every agent command (a guard-rail edit; the owner approved it) | built |
| QI1 | the `pool.state` frame, the meter and the chat's mark | built |
| QJ1, QJ2 | `metrics.db`, the rollups and the loop monitor; the page's observers and the guarded route | built |
| QI2 | the notice | built, cut: See chats only |
| QK1 | Activity | built, cut: Now, Chats and Services (by time); no slots or line |
| QK2 | the hour's graphs and the usage projection | built |
| QL | the rate-limit counter and prices | built |

What the cut leaves out, and so what v0.1 does and doesn't do:
- **Nothing waits.** No classifier (QA), slots or line (QC), budgets as limits (QB) or `run_command` changes (QD). Every command still starts at once, with no jobs variables and no usage line in its result, and with no `cores` argument.
- **The memory stop uses fixed defaults.** `src/pool/budget.ts` sizes 2 cores and the same share of 75% of memory to the machine. Nothing in `permissions.json` changes it, and Guard rails has no row for it.
- **The meter shows commands, not slots.** It says calm, busy or strained with the reason, desk's share of CPU, and each chat's cores, but has no "of N slots", no "waiting" and no "paused by you".
- **The notice (QI2, cut)** shows once per strained spell with See chats. Pause new builds and Lower slots wait for QC.
- **Activity (QK1, cut)** has Now, Chats, the last hour's graphs (QK2), usage this month, Services and Rate limits (QL). Slots and the line wait for QC. **Services** is by time alone, since there is no classifier (QA): a command that has run for over a minute is listed with its chat's cores and memory, which are the whole chat's commands together, not the command's own, and it has no Stop. **Chats** has a column for the chat's state, cores, memory, tokens and cost and model, and none for a command's class or time. Processes a command left running are not listed, since QG2 is after v0.1.
- **macOS only for the watch** (QG1). Linux has the probe, the metrics and `nice`, and no hard caps (QE2, QE3).
- **`bun:ffi` in `src/pool/probe/` and `watch.ts`** is built, with open question 11 still waiting for the owner's yes on CLAUDE.md's rule.

Read first: `docs/principles.md` and `CLAUDE.md`. Then these specs:
- `docs/spec/isolation.md`: the measured budgets, and "What desk does not adopt";
- `docs/spec/placement.md`: the `command` signal, moves and the save step;
- `docs/spec/cloud.md`: providers, Increment 2's service unit, and `MachineProvider`;
- `docs/spec/m3.md`: the sandbox;
- `docs/spec/v0.1-plan.md`: settled rule 3, which puts caps in `permissions.json` `limits`.

Then, on main: `src/tools/run-command.ts`, `src/sandbox/index.ts` and `processes.ts`, `src/permissions/limits.ts` and `src/loop/asks.ts`.

## The idea in one picture

```
 chats, any number ── thinking: never limited
   │ run_command
   ▼
 classify(text) ── light ──── runs now ──────────────────┐ every command: nice 10, a budget
   ├─────────────── service ── runs now, listed ──────────┤ (the default one unless heavy), and
   └─────────────── heavy ──── the line ──► a slot ───────┘ CARGO_BUILD_JOBS=2 GOMAXPROCS=2 …
                               the chat served longest ago goes first
 Linux: a cgroup per command (cpu.max, memory.max)    macOS: priority, variables, a memory watch
 any command over its budget for 10 s ──► counted at what it uses, so new grants wait
 probe every 2 s: memory, swap, heat, power, CPU ──► slots up or down ──► meter: calm · busy · strained
 later: slots full for 30 s and a box is free ──► a test run, or a whole chat, goes to the box
```

## Words

- **Chat:** a root thread, with its branches and side questions, which name it in `branch.chat`. It is the unit of fairness.
- **Light, heavy, service:** what the classifier makes of a command:
  - **heavy:** builds, tests, installs and compilers;
  - **service:** dev servers and watchers;
  - **light:** everything else, unknown commands included.
- **Core:** a logical CPU, as `os.availableParallelism()`, Activity Monitor and cgroups count them. The machine facts also show physical cores.
- **Budget:** the cores and memory one command may use. The **default budget** is 2 cores and the same share of memory. It is every light command's and service's budget, and a heavy command's unless the owner raised it.
- **Capacity:** the cores and memory that commands may use in all: the machine's, minus what's kept for you. **Slots** are capacity divided by the default budget, and that's the number the meter shows.
- **The line:** heavy commands waiting for a slot.
- **Promotion:** a command that turns out to use more than it was counted for starts counting against capacity at what it uses. That's a light command or a service past 2 cores, or a heavy command past its own cores.
- **Strain:** calm, busy or strained, read from the probe.
- **Box:** a server in the pool. A **standby** box is stopped and costs only its disk. **Overflow** is work sent to a box because the local slots are full.

## Decisions (the owner, 2026-12-17)

1. **Agents and commands.** Thinking agents have no cap. Only heavy commands take slots; light ones run at once.
   - Commands are classified from their text plus your patterns, and an unknown command is light.
   - A command of any class that uses more than it was counted for, for more than about 10 s, is promoted: past about 2 cores for a light command or a service, past its own cores for a heavy one.
2. **Slots and the line.**
   - Slots are weighted in cores. The default budget is about 2 cores plus a share of memory, scaled to the machine. A command that asks for more takes more, up to what the slots there are now allow.
   - The line is fair: the chat that held a slot least recently goes first, then arrival order.
   - Stop takes a command out of the line.
   - No chat holds a slot while an approval card waits.
   - Services start at once at background priority, with the default budget, and show in Activity.
3. **Priority.** Every agent command runs at background priority, so desk, the page and your apps come first. Two cores are kept for you.
4. **Budgets.**
   - Budgets reach tools through each tool's own variables.
   - The model's instructions name its budget, and each heavy result says what it used.
   - The model may ask for more. Only you raise a budget: once or always for this project on the card, or per project in Settings.
   - Principle 6 applies: no model, peer, tool or repo file loosens a budget. A command's text decides only whether it waits for a slot, never whether it has a budget.
5. **Enforcement.** On Linux, hard caps per command through cgroups v2. On macOS, priority, variables and watching: a command far over its memory budget is stopped, with a clear message, once memory runs low (pressure warn, or 1 GB of swap growth), up to one 2 s sample late.
6. **Adaptive slots.** Slots go down when memory is low, the machine is hot or it's on battery, and up when it's idle. They always stay within your min and max, and desk says why.
7. **Machine awareness.** desk knows the cores, memory, swap, free disk, power, heat, and its own share of the CPU against the rest. It samples them cheaply every few seconds.
8. **What you see.** A meter that's always visible, a "using N cores" mark on each chat, a one-time notice after minutes of strain, and an Activity view.
9. **Metrics are always on,** at well under 1% of a core. They're kept for 7 days beside the event log, not in it, and never sent anywhere.
10. **Recording.** Waiting time and slot are recorded on the step for you. The line's live state isn't stored. Waiting never changes the bytes sent to the model.
11. **The server pool** extends placement.md and comes later, as later packages.
    - One always-on server, and stopped standby boxes.
    - Machines for single agents, spot boxes as an option, and Mac boxes only on request.
    - Overflow of one command or a whole chat.
    - A spend cap, and providers as packages.

## Classifying a command

`classify(command, patterns)` in `src/pool/classify.ts` is pure, and returns `{class: "light" | "heavy" | "service", kind?: "build" | "check" | "install" | "service" | "migrate"}`. placement.md's `command` signal uses the same function, so one list decides both (see "Changes").

**The class decides only whether a command waits.** The text is the model's, a flag can mean one thing to one tool and another to the next, and `npm start` runs whatever `package.json` says. So no class escapes a budget: light commands and services have the default one, Linux caps every command at its budget, and promotion counts any command that goes over its own (below).

**How it reads a command.**
1. It splits the text on `&&`, `||`, `;` and `|`.
2. It drops leading `NAME=value` pairs and the wrappers `time`, `nice`, `npx`, `bunx`, `pnpm exec`, `yarn exec`, `uv run` and `poetry run`.
3. It reads the string inside `sh -c` or `bash -c` one level deep.
4. It matches the first words of each part.

A compound command is heavy if any part is heavy. Otherwise it is a service if any part is one. Otherwise it is light.

| Kind | Built-in first words |
|---|---|
| check (heavy) | `jest`, `vitest`, `pytest`, `tox`, `nox`, `mocha`, `playwright test`, `cypress run`, `bun test`, `cargo test` or `check` or `clippy`, `go test` or `vet`, `tsc` (not `-w` or `--watch`), `swift test`, `dotnet test`, `bazel test`; a package script named `test`, `lint`, `typecheck`, `check`, `ci` or `e2e` |
| build (heavy) | `make`, `cmake --build`, `ninja`, `cargo build`, `rustc`, `go build`, `gcc`, `g++`, `clang`, `clang++`, `cc`, `c++`, `mvn`, `gradle`, `./gradlew`, `bazel build`, `xcodebuild`, `swift build`, `dotnet build`, `next build`, `vite build`, `webpack`, `rollup`, `bun build`, `docker build`, `docker compose build`; a package script named `build`, `compile` or `bundle` |
| install (heavy) | `npm`, `pnpm`, `yarn` and `bun` `install`, `i`, `ci` and `add`; `pip install`, `uv sync`, `poetry install`, `bundle install`, `go mod download`, `cargo fetch` |
| service | a package script named `dev`, `start`, `serve`, `watch` or `preview`; `vite` alone or `vite dev`, `next dev`, `nodemon`, `webpack serve`, `docker compose up` without `-d`, `rails server`, `flask run`, `uvicorn`, `python -m http.server`; any check above with `--watch`, or with `-w` for `tsc`, `mocha` and `vitest` |
| migrate (light) | `prisma migrate`, `alembic upgrade`, `rails db:migrate`, `terraform plan` and `apply` |

- **Package scripts** are `npm run <name>`, `npm test` and `npm start`, and `pnpm`, `yarn` or `bun` with `run <name>` or the bare name. The managers' own commands come first: `npm ci` is an install, and `bun test` is Bun's test runner. Only the name is read; `package.json` is never opened.
- **A watch flag wins.** `--watch` makes a check a service, since it never ends. So does `-w` for `tsc`, `mocha` and `vitest`, where it means watch. For Jest, `-w` is `--maxWorkers`, so `jest -w 2` and `npm test -- -w 2` stay heavy.
- **Migrations are light.** They wait on a database or the network, not the CPU. placement still treats them as long-running work.
- **Your patterns** live in `limits.resources.patterns` as `{heavy, service, light}`. Each pattern is a sequence of first words, where `*` stands for one word, such as `"just build"` or `"./scripts/*"`.
  - Patterns are checked before the built-in list.
  - A `light` or `service` pattern exempts commands from the line, so either counts as a loosened guard rail.
- **Promotion** catches what the list and the class miss, in every class.
  - A light command or a service is promoted when it uses more than `promoteCores` (2) for more than `promoteAfterSeconds` (10), or more memory than the default budget. On Linux its cgroup already caps it at the default budget, so there it is promoted once it has been held at that cap for 10 s, as `cpu.stat`'s `nr_throttled` shows.
  - A heavy command is promoted when it uses more than its own cores for 10 s. Only macOS sees this, where a `-j16` or `--maxWorkers=16` in the command, or a worker count in a repo file, beats every jobs variable. On Linux its `cpu.max` holds it.
  - A promoted command counts against capacity from then on: its cores at the most it has used over any 10 s, rounded up, and its memory at its peak. A service counts until it ends too, which today is at most its command's timeout (open question 6).
  - It is never paused. New heavy commands simply wait until capacity is free again.
  - Its result says "Counted as heavy after 10 s: it used 3.4 cores", or for a heavy command "Counted as 8 cores after 10 s: it used 7.6". Activity offers "Treat `node scripts/*` as heavy", which writes a heavy pattern.

## Slots and the line

`src/pool/slots.ts` keeps the line in memory.
- **Capacity** in cores is the logical cores minus `reservedCores` (2), and is at least 1.
- **Capacity** in memory is total memory minus `reservedMemoryPercent` (25%).
- **A command's memory budget** is capacity memory × its cores ÷ capacity cores, rounded down to 0.5 GB and never under 1 GB. For example:
  - on the 16-thread, 64 GB Intel Mac from isolation.md: 14 cores and 48 GB, so 2 cores and 6.5 GB each, in 7 slots;
  - on an 8-core, 16 GB laptop: 6 cores and 12 GB, so 2 cores and 4 GB each, in 3 slots.
- **A grant needs both** the cores and the memory to be free. A command that asks for more cores takes more of both.
- **A request is clamped to the slots there are now.** Its cores are cut to at most the count's cores, slots now × the default budget, and never past capacity, and its memory to their memory. While it waits it is clamped again, from what was asked, each time the count changes. So the first in line always fits once what runs before it ends: a hot Mac, a battery, `maxSlots` or Lower slots can't stall the line.
- **Order.** Among chats, the one whose last grant is oldest goes first, and a chat never served counts as oldest. Ties go by arrival, and a chat's own commands keep their arrival order. So a chat with five subtasks queued can't starve a chat with one command.
- **No backfill.** When the first command in line doesn't fit, nothing behind it starts, even a command that would fit. This keeps big requests from starving (open question 1).
- **Stop.** The wait listens to the call's signal. Stop takes the command out of the line, and the call ends with "Stopped while waiting for a slot. Nothing ran."
- **Cards come first.** A command's permission card and its budget card are both answered before it joins the line. `run_command` never asks while it runs. A later tool that has to ask mid-run must give its slot back first, and join the line again after the answer.
- **The timeout** counts from the start of the run, not the wait. A wait has no cap of its own: Stop and Activity are the way out (open question 9).
- **Drains and restarts** end waiting calls as Stop does. The line is never persisted.
- **Light and service commands** start at once and take no slot, at the same priority as the rest. They still have the default budget: Linux caps them at it, and promotion counts them once they pass it.

The chat shows the wait as `live.status` text, which is never stored: "Waiting for a slot: 2nd in line, 7 of 7 in use".

## Priority

- **Every command runs under `nice -n 10`,** light and service ones included. `sandboxedSpawn` puts `nice` outside the sandbox's wrapper, and every process the command starts inherits it.
- **`nice` runs by an absolute path,** looked up once in system folders only, as `BWRAP` is (`/usr/bin/nice` on macOS and current Linux). Found by bare name, it would come from the command's PATH, resolved against the workspace, so a planted `node_modules/.bin/nice` would run outside any sandbox. In review, spawning `nice` by name with `PATH=node_modules/.bin:/usr/bin:/bin` ran a planted one.
- **The pid namespace is known from the sandbox, not from argv[0].** Today `sandboxedSpawn` sets `inPidNamespace` when the command it spawns is `BWRAP`. With `nice` or the cgroup snippet's `/bin/sh` first, that test fails, and on Linux `killLeftovers` would then signal the command's process group, an id another process may hold by then. So `inPidNamespace` comes from the sandbox the command was wrapped in: bwrap anywhere in the chain.
- **On macOS, `nice` orders work against your apps across the whole system.** desk doesn't use `PRIO_DARWIN_BG` (`taskpolicy -b`). `sys/resource.h` says that one "lowers CPU, disk IO, and networking priorities". Apple's tuning guide says that on Apple silicon the system is "more likely to run background tasks on lower performance cores", so a build there would crawl. Whether to add `taskpolicy -c utility` is open question 2.
- **On Linux, `nice` counts only inside one cgroup.** sched(7) puts it this way: "Under group scheduling, a thread's nice value has an effect for scheduling decisions only relative to other threads in the same task group." So with hard caps, priority comes from cgroups instead:
  - `agents/` gets `cpu.weight` 20 against desk's own leaf at 100, so desk's event loop comes before any command;
  - `agents/`'s `cpu.max` keeps the reserved cores free for everything outside desk.
  - Without delegation, `nice` still orders commands below desk itself.
- **Disk priority** is open question 3.

## Budgets reach the tools

Every command gets these variables, set to its own cores, or to the default budget for light and service commands. A misclassified build then still follows the budget. Each line was checked against the tool's own docs (see Sources).
- **A variable only ever lowers a tool's default.** A tool that runs one job at a time unless told, as GNU make and Maven do, gets no variable: one would turn every build of it parallel, and a project not written for that would fail only inside desk.
- **CMake's is the one exception,** and it's safe: see its row.

| Tool | What desk sets | What the docs say |
|---|---|---|
| GNU make | nothing | It runs one job at a time unless given `-j`, and a `-j` on the command line beats `MAKEFLAGS`, so `MAKEFLAGS=-jN` could only raise it. The model is told `make -jN`. Sub-makes share those jobs. |
| CMake | `CMAKE_BUILD_PARALLEL_LEVEL=N` | The same as `cmake --build --parallel N`. Added in 3.12. It lowers Ninja's default, a few more jobs than cores. With the Makefile generator, which runs one job at a time by default, it raises the build to N, which is safe because CMake writes those Makefiles to run in parallel. |
| Ninja | nothing it reads | It has no jobs variable. Through `cmake --build` it gets the line above; called directly, it needs `-j N`. Since 1.13 it can join a FIFO jobserver in MAKEFLAGS (open question 4). |
| Cargo | `CARGO_BUILD_JOBS=N` | The variable for `build.jobs`, which defaults to the logical CPUs. Environment variables override config files. |
| Rust tests | nothing | `RUST_TEST_THREADS` is deprecated, so the model is told `-- --test-threads=N`. `available_parallelism` reads cgroup quotas on Linux. |
| Go | `GOMAXPROCS=N` | It is also the default for `go build -p` and for `go test -parallel`. Go 1.25 reads the cgroup CPU limit on Linux by itself; setting the variable turns that off, which is harmless because the two match. |
| Rayon | `RAYON_NUM_THREADS=N` | Used when the pool size isn't set in code. |
| OpenMP, GNU `nproc` | `OMP_NUM_THREADS=N`, `OMP_THREAD_LIMIT=N` | `nproc` takes these two as its minimum and maximum, so `make -j$(nproc)` scripts follow the budget. |
| Python | `PYTHON_CPU_COUNT=N` | Python 3.13 and later: it overrides `os.cpu_count()` and `os.process_cpu_count()`. |
| pytest-xdist | `PYTEST_XDIST_AUTO_NUM_WORKERS=N` | The worker count for `-n auto`. |
| Maven | nothing | It builds one module at a time unless given `-T`. `MAVEN_ARGS=-T N` (3.9.0 and later: "arguments passed to Maven before CLI arguments") would turn on the parallel builder for every project, including ones not written for it. The model is told `mvn -T N`. |
| Jest, Vitest | nothing they read | Their docs name no variable. Both default to all cores minus one, so the model is told `--maxWorkers=N`. |
| Gradle | nothing it reads | `org.gradle.workers.max` has no documented variable, so the model is told `-Dorg.gradle.workers.max=N`, the documented way to pass a Gradle property. |
| `bun test` | nothing it reads | It runs files in one process unless `--parallel`, whose default is the core count, so the model is told `--parallel=N`. |

**What the model is told.** `run_command`'s description gains a paragraph of about 90 tokens, built when the thread is created from the budget in force then, and pinned with the tools:

> Builds, tests and installs share this machine with other chats. They wait for a free slot and run with N cores and M GB. desk sets CMAKE_BUILD_PARALLEL_LEVEL, CARGO_BUILD_JOBS, GOMAXPROCS, RAYON_NUM_THREADS, OMP_NUM_THREADS, PYTHON_CPU_COUNT and PYTEST_XDIST_AUTO_NUM_WORKERS to match. Other tools need a flag: `make -jN`, `mvn -T N`, jest and vitest `--maxWorkers=N`, gradle `-Dorg.gradle.workers.max=N`, `bun test --parallel=N`, `cargo test -- --test-threads=N`. Pass `cores` only when a command needs more; the owner decides. Run dev servers and watchers as their own commands.

**What each heavy result says.** The first line is today's "Exit code N.", and the usage line follows it:

> Ran with 2 cores and 6.5 GB. Used 1.9 cores on average, 3.1 GB at peak, 41 s.

- **The average** is CPU time over wall time, from `subprocess.resourceUsage()`. A probe on this Mac showed it counts the grandchildren a shell waits for: two busy subshells gave 1.91 cores.
- **The peak** is `memory.peak` on Linux. On macOS it is the largest sum of the 2 s samples, or the single process's `maxRSS` for a command too short to sample.
- **When the budget was missed,** a second line names the cause:
  - on macOS, for a command that averaged more than its cores: "It used more cores than its budget. A `-j` or `--maxWorkers` in the command, a worker count in the repo's config (such as `jest.config`'s `maxWorkers` or pytest's `addopts`), or a tool that reads no jobs variable may be why. Pass the tool's jobs flag set to 2.";
  - on Linux: "Held to 2 cores 38% of the time." That figure comes from `cpu.stat`'s `throttled_usec`.
- **Light commands and services** get no usage line, unless promoted.
- **Wait time is never in the output** (decision 10).

## More cores: the card

`run_command` gains an optional `cores` input, an integer of at least 1, which only new threads see, because tools are pinned.
- **Up to the budget,** it is used as given. A command asking for 1 core takes half a slot.
- **Above the budget,** the tool asks before it joins the line, with a budget ask (`kind: "budget"`, see "Changes") whose answer has three values, not a yes or no:

> **More cores?** "Fix the parser" asks to run `cargo build --release` with 8 cores. Its budget is 2 cores and 6.5 GB. With 8 cores it takes 4 of the 7 slots there are now, and 27 GB.
> [Allow once] [Always for this project] [Run with 2]

- **The card counts the slots there are now.** When they allow less than asked, it says so: "There are 3 slots now, so it would run with 6 cores unless more are free by its turn."
- **Allow once** runs it with 8, or with what the slots allow when its turn comes.
- **Always for this project** also writes `limits.resources.workspaces["<folder>"].cores = 8` to `permissions.json` through `writePermissions`, from the answer route, which is the owner's. A version is kept, so it can be undone. Guard rails shows it as loosened.
- **Run with 2** runs it with its budget, and is recorded as its own decision, `keep_budget`, never as a refusal. The result says "The owner kept the budget at 2 cores."
- **When another chat's message started the work,** the card names that chat and offers no Always, as asks.ts does for peers.
- **YOLO never answers a budget card.** In a YOLO chat the command runs with its budget at once. The result says "Asked for 8 cores; ran with 2. Only the owner raises budgets", and Activity lists the request.
- **Memory follows cores.** A project that needs memory more than cores gets it from its row in Settings.

## Enforcement

### Linux: a cgroup per command (hard caps)

Hard caps need desk to run as a service with a delegated cgroup. cloud.md's unit `desk.service` gains `Delegate=yes`. systemd then leaves that subtree to desk: the unit's processes may create sub-cgroups, and the main process must move itself into one. The `user@.service` that systemd ships today delegates `pids memory cpu` and no `io`. Older releases may delegate fewer, so desk reads `cgroup.controllers` rather than assuming.

At start, `src/sandbox/cgroup.ts`:
1. Reads its own cgroup from `/proc/self/cgroup`.
2. Checks that it can write that cgroup's `cgroup.subtree_control` and `cgroup.procs`, which systemd hands to the user on delegation, and that `cpu` and `memory` are listed. If not, there are no hard caps, and `desk doctor` says why.
3. Moves itself into a leaf, `desk/`. Under the no-internal-process rule, a cgroup that gives controllers to its children holds no processes itself.
4. Turns on `+cpu +memory +pids` for the children.
5. Makes `agents/` with:
   - `cpu.max` = capacity cores × 100000, with a period of 100000;
   - `cpu.weight` 20;
   - `memory.high` = capacity memory;
   - the same controllers turned on for its own children.

Each command gets `agents/<call id>/`:
- **Every command** gets `cpu.max` = its cores × 100000, `memory.high` = its memory budget, `memory.max` = `memoryStopFactor` (2) times that, and `memory.oom.group` 1. A light command's or a service's budget is the default one, so no class escapes the caps. The kernel docs say `memory.high` throttles and never calls the OOM killer. Past `memory.max` the OOM killer runs inside the cgroup, and `oom.group` kills the whole command, not one random child.
- **Promotion writes nothing here,** since the caps already hold. It only counts the command against capacity.
- **The child joins before it runs anything.** The argv starts with a fixed snippet that takes the folder as an argument and never puts it into the shell text:

  ```
  /bin/sh -c 'echo $$ > "$1/cgroup.procs" && shift && exec "$@"' sh <folder> /usr/bin/nice -n 10 /usr/bin/bwrap …
  ```

  So bwrap and everything under it start inside the cgroup, and no grandchild gets out. `/bin/sh`, `nice` and bwrap are all absolute paths found in system folders, so neither `exec "$@"` nor `nice` searches the command's PATH. Moving a process needs write access to `cgroup.procs` in the common ancestor of the two cgroups, which is desk's delegated root.
- **At exit,** desk reads:
  - `cpu.stat`'s `usage_usec` and `throttled_usec`;
  - `memory.peak`, where the kernel has it;
  - `memory.events`' `oom_kill`, which makes the result say "Stopped: it went over its 13 GB memory cap".

  Then it writes 1 to `cgroup.kill` for any leftovers, and removes the folder.
- **Inside the sandbox, `/sys/fs/cgroup` is read-only,** through bwrap's `--ro-bind / /`, so a command can't raise its own limits (to check).
- **Not delegated:** for example, desk started from a terminal. Then there are no hard caps. Commands keep the priority, the variables and the watch, and `desk doctor` says: "Hard caps are off: desk isn't running as a delegated service. `desk service install` turns them on." Wrapping a terminal desk in `systemd-run --user --scope -p Delegate=yes` is open question 10.

### macOS: priority, variables and a watch

`src/pool/watch.ts` runs every 2 s while any command runs:
- **What it reads.**
  - CF's libproc process table, `processTable()` from `src/sandbox/processes.ts`, at 1.6 ms a scan, finds each command's processes by its session, as `killLeftovers` does.
  - The watch keeps them as a set per command. At every sample it adds any process whose parent is in the set and drops those that are gone, so a child that calls `setsid` later still counts while its parent lives.
  - `proc_pid_rusage` (flavor `RUSAGE_INFO_V1`) from `libproc.h` gives each process's `ri_user_time`, `ri_system_time`, `ri_child_user_time`, `ri_child_system_time` and `ri_phys_footprint`.
  - The child times are the CPU of the children a process has already reaped. They count jobs that start and end between two samples, which a build such as `make -j4` over small files does all the time: reading only live processes put 3.6 cores at 0.1 to 0.3. A member that has left, with its parent still in the set, has its last-seen CPU taken off, because its total now shows in the parent's child time.
  - Summing the changes gives the command's cores over the last 2 s and its memory.
- **The memory stop.**
  - It applies to a command at `memoryStopFactor` (2) times its memory budget when memory pressure is warn or critical, or when swap grew by more than 1 GB in the last minute.
  - It also applies to any command over the whole capacity memory.
  - It acts on the 2 s samples, so it can be up to one sample late. In review, one process touched 3 GB in 1.27 s, so a command can add about 4.7 GB, and the Mac can start to swap, before the next sample.
  - The stop goes through the command's own abort, as Stop does. The result says: "Stopped: it used 14.2 GB, more than twice its 6.5 GB budget, while the Mac was running out of memory. Run it with fewer workers, or ask for more cores; memory grows with them."
- **Promotion** reads the same samples. On Linux it reads the command's own `cpu.stat`.
- **Leftovers.** When a command ends, the processes in its set that are still alive are listed in Activity as left running.

The watch spawns nothing: in isolation.md's measurements, each `ps` call cost 56 ms. It costs about 2 ms every 2 s while commands run, to be measured in QG.

### Not enforced

- `docker build` and `docker run` run under Docker's daemon. The budget line names `--cpus` and `--memory` for `docker run`.
- On macOS, CPU is never capped; heavy work is only counted, deprioritised and watched.
- On macOS, a `-j` or `--maxWorkers` in the command, or a worker count in the repo's config, can use more cores than the budget. Promotion counts such a command at what it uses, so new grants wait, but nothing slows it.
- On macOS, a process that calls `setsid` and whose parent exits between two samples leaves its command unseen. It isn't counted or stopped for memory, and it outlives the command. On Linux, bwrap's pid namespace ends it with the command, and the command's cgroup, where there is one, still counts it.

## Adaptive slots

`slotsNow(facts, limits, previous)` in `src/pool/adapt.ts` is pure. It runs every 10 s on the probe's samples. It returns a slot count and one reason, and the smallest count wins:

| When | Slots | The meter says |
|---|---|---|
| macOS memory pressure critical, Linux PSI `memory some avg10` over 40%, or swap growing by 1 GB a minute | `minSlots` | memory nearly full |
| memory pressure warn, or PSI over 10%, or MemAvailable under one budget | half | memory is low |
| thermal pressure heavy or worse | half | the Mac is hot |
| thermal pressure moderate | three quarters | the Mac is warm |
| on battery | half | on battery |
| everything outside desk used under half a core for a minute, and nothing above applies | all cores, so your reserve is lent | idle: using your 2 cores until you're back |
| otherwise | capacity | |

- **Bounds.** The count stays within `minSlots` and `maxSlots`. It drops at once, but it rises only after 60 s with nothing pulling it down.
- **Running commands are never stopped by a lower count;** new grants wait, and waiting requests are clamped to the new count (see "Slots and the line"). On Linux, desk also lowers `agents/`'s `cpu.max` at once.
- **Your load ends a loan.** A lent reserve goes back within one sample once your own load returns. On Linux, `cpu.max` drops; on macOS, new grants stop.
- **`adaptive: false` keeps slots at capacity.** It is a loosened guard rail.
- **The thresholds** are first guesses, to be tuned in QM.

Hot machines are common, not rare. While this spec was written, the 8-core Intel Mac from isolation.md read thermal pressure 2 (heavy), and `pmset -g therm` showed `CPU_Speed_Limit = 32` with a load average near 13.

## Machine facts

`src/pool/probe/` samples the machine every 2 s. It spawns nothing: on macOS it reads through `bun:ffi`, and on Linux through `/proc` and `/sys`. The last hour stays in memory as a ring of samples.

| Fact | macOS | Linux |
|---|---|---|
| Cores | `os.availableParallelism()`; sysctl `hw.physicalcpu` and `hw.logicalcpu`; `hw.perflevel0` and `hw.perflevel1` for performance and efficiency cores on Apple silicon | `os.availableParallelism()`; physical cores from `/sys/devices/system/cpu/cpu*/topology` |
| Memory | `os.totalmem()`, `os.freemem()`; sysctl `kern.memorystatus_vm_pressure_level` | `/proc/meminfo` `MemAvailable` ("An estimate of how much memory is available for starting new applications, without swapping"); `/proc/pressure/memory` |
| Swap | sysctl `vm.swapusage` | `/proc/meminfo` `SwapTotal`, `SwapFree` |
| Free disk | `fs.statfsSync` on the data folder and each running chat's workspace | the same |
| CPU, desk's share and the rest | `os.cpus()` time deltas; desk's own `process.cpuUsage()` plus its commands from the watch | `/proc/stat`; desk's cgroup `cpu.stat` |
| Power | `IOPSGetTimeRemainingEstimate()`: −2, `kIOPSTimeRemainingUnlimited`, means mains power | `/sys/class/power_supply/*/status` is `Discharging` on battery |
| Heat | the notify(3) key `com.apple.system.thermalpressurelevel`: 0 nominal, 1 moderate, 2 heavy, 3 trapping, 4 sleeping, from `OSThermalNotification.h` | throttle counters where the CPU exposes them (to check); servers report none |

- **Measured on this Mac** with Bun 1.4.5:
  - a full macOS sample of six reads takes 0.57 ms;
  - of that, `IOPSGetTimeRemainingEstimate` takes 0.32 ms, `notify_get_state` 0.10 ms, one sysctl 0.014 ms, `os.cpus()` 0.012 ms and `os.freemem()` 0.006 ms.

  Power is read every 30 s, and the rest every 2 s.
- **The memory pressure sysctl isn't documented.** Its values (1, 2 and 4) match the documented `DISPATCH_MEMORYPRESSURE_NORMAL`, `_WARN` and `_CRITICAL`. The dispatch source would need a dispatch queue that `bun:ffi` can't easily serve, so the sysctl is a Checked item.

## What you see

All of this is one UI package, `src/web/packages/pool/`. It is fed by a `pool.state` live frame, which is never stored, sent at most every 2 s and only on change. The frame holds the strain and its reason, slots in use and in total, who is waiting, each thread's cores to a tenth (the page sums a chat's branches, then rounds up), and the CPU of desk and of the rest.

### The meter

- **Where.** A `status` contribution, one line at the right of the strip above the main area, so every shell shows it.
- **What it says.** The words always come with the color, never the color alone. Clicking it opens Activity.
  - **calm** (grey): "calm · 2 of 7 slots · desk 18% of CPU"
  - **busy** (amber): every slot in use, someone waiting, total CPU over 75% for 10 s, the machine warm, or heavy work on battery. "busy · 7 of 7 slots, 3 waiting · desk 71% of CPU"
  - **strained** (red): memory pressure warn or worse, swap growing, heat heavy or worse, desk's event-loop p99 over 50 ms, or the page's input delay p95 over 33 ms. Those are isolation.md's budgets. "strained · memory nearly full · 4 of 7 slots"

### The chat's mark

- **Where.** In `thread.mark` beside each chat in the list, and in `chat.header`.
- **What it says.** "2 cores" while the chat's commands run, as the sum of their cores over the last 10 s rounded up. "waiting" while one is in line.

### The notice

- **When.** After `noticeAfterMinutes` (3) of strain, a banner shows once per strained spell, and at most once an hour after you dismiss it:

> This machine has been strained for 3 minutes: desk's commands are using 11 cores and memory is nearly full.
> [Pause new builds] [Lower slots] [See chats]

- **Pause new builds** holds the line until you press Resume on the meter or in Activity. Running commands and thinking go on.
- **Lower slots** halves the max for this session, with Undo. A lasting change is made in Settings.
- **See chats** opens Activity.

Pause and lower live in memory and end at restart. While paused, the meter says "paused by you".

### Activity

Activity is a `page` at `#activity`, as the app's hash router takes `#name`, with a palette command and the meter as ways in.
- **Now.** The meter's words, and the machine: performance and efficiency cores, memory, swap, free disk, power, heat, desk's share against the rest, and why the slot count is what it is.
- **Chats.** Each running chat, with its state read from reply.ts (thinking, running a command, waiting for you, waiting for a slot), and its commands with their class, cores, memory and time (**in v0.1** a row per chat, with its commands' cores and memory together, and no class or time). On macOS, processes a command left running are listed under it. Each chat also shows today's tokens and cost, per subtask and per model.
- **Slots and the line.** Who holds what, who waits, for how long and why, and promoted commands with "Treat as heavy". Budget requests made in YOLO chats are listed here too.
- **Services.** Each one with its CPU and memory, and Stop. **In v0.1** there is no classifier, so a service is any command that has run for over a minute, shown with its chat's cores and memory (the chat's commands together) and no Stop.
- **Rate limits.** The 429 and 529 retries per model in the last hour.
- **The last hour.** Plain SVG lines from the ring: CPU in total and desk's, memory, slots in use, the line's length, event-loop p99 and the page's input delay.
- **Pool** (later). Boxes, their state, hours and cost today, and standby disk cost per month.

Cost needs a price per model. No price table exists in desk yet, so each provider package declares one, with the date it was checked (providers.md). Until then, Activity shows tokens and leaves cost empty, saying why.

## Always-on metrics

- **desk's event loop.** `perf_hooks.monitorEventLoopDelay({resolution: 250})`, about 4 Hz. It is read and reset each minute.
  - A probe at 4 Hz sees a stall only if the stall overlaps a tick. Any stall of 250 ms or more is always caught, but a 90 ms block between ticks measured 3 ms.
  - Sampling at 100 Hz while a reply runs is open question 5. isolation.md's harness stays the precise tool.
  - `performance.eventLoopUtilization()` returns zeros in Bun 1.4.5, so it isn't used.
- **The page.**
  - `PerformanceObserver` on `event` entries, with `durationThreshold: 16`. The input delay is `processingStart − startTime`. MDN marks Event Timing Baseline 2025.
  - `longtask` entries, where `PerformanceObserver.supportedEntryTypes` has them. MDN says Long Tasks isn't Baseline, so elsewhere the page reports none.
  - The page sends a summary once a minute, while visible, through a guarded `POST /api/metrics/page`. The body is checked with zod.
- **Where they're kept.** `metrics.db` sits beside `desk.db` in the data folder. Its code is `src/store/metrics.ts`, which uses `bun:sqlite`.
  - One row per minute and series: p50, p95, p99, max and count. The series are:
    - event-loop delay;
    - page input delay and long-task time;
    - CPU in total, desk's own, and its commands';
    - memory used and swap used;
    - slots in use, the line's length, and waiting seconds;
    - heat and power;
    - rate-limit hits per model.
  - Rows are kept 7 days and pruned hourly.
  - It is never synced, never backed up and never sent anywhere. Deleting it loses nothing that's true.
- **Cost, measured on this Mac** as Bun 1.4.5 processes run for 30 s each, in % of one core:
  - an idle Bun process: 0.273;
  - with the 250 ms loop monitor: 0.312;
  - with the 2 s machine sample: 0.286;
  - the ffi reads add about 0.03.

  Together that is under 0.1% of a core above idle. The 10 ms loop monitor measured 0.566.

## What is recorded

- **For you, not the model.** The tool's `display` holds `pool: {class, kind, cores, memoryGB, waitedMs, used: {cores, peakGB, seconds}, promoted?, stopped?}`. `display` is UI-only: the request builder never sends it. The tool card shows "waited 1 min 12 s · 2 cores · used 1.9".
- **The model sees only the usage line** in the output. A command that waited 5 minutes gives the same bytes as one that didn't.
- **Live state is never stored.** That covers the line, the meter and the `live.status` text.
- **Raised budgets** go to `permissions.json`, with versions kept. Pause and lower are in memory.
- **The description paragraph and the `cores` input** exist only in threads created after the package lands. Older threads keep their pinned tools.

## Settings

```jsonc
// ~/.desk/permissions.json, the "limits" section. These are caps, so only you
// raise them, and Settings, Guard rails shows each one you loosened. Every field is optional.
{
  "limits": {
    "resources": {
      "reservedCores": 2,            // kept for you; at least 1 core is always left for commands
      "reservedMemoryPercent": 25,   // kept for you and the system
      "coresPerCommand": 2,          // the default budget; its memory is the same share of capacity
      "minSlots": 1,
      "maxSlots": 8,                 // absent: as many as fit
      "adaptive": true,              // false: slots stay at capacity
      "promoteCores": 2,
      "promoteAfterSeconds": 10,
      "memoryStopFactor": 2,         // stop a command at this many times its memory budget (macOS: while memory is low)
      "patterns": { "heavy": ["just build"], "service": ["task dev"], "light": ["./quick.sh"] },
      "workspaces": { "/path/to/big-repo": { "cores": 8, "memoryGB": 24 } }   // "Always for this project"
    },
    "pool": {                        // absent: no server pool
      "dailySpendUsd": 5,
      "maxBoxes": 2,
      "overflow": "checks",          // "off" | "checks" | "chats"
      "spot": false,
      "mac": false
    }
  }
}
```

```jsonc
// ~/.desk/settings.json, the "pool" section: preferences. Every field is optional.
{ "pool": { "noticeAfterMinutes": 3, "idleMinutes": 15, "overflowAfterSeconds": 30 } }
```

- **Read per decision.** `loadLimits` reads both limits sections each time, so an edit applies at once. A broken file falls back to the tight defaults.
- **What counts as loosened.** Guard rails shows a value as loosened when:
  - `reservedCores` or `reservedMemoryPercent` is lower than the default;
  - `coresPerCommand`, `promoteCores`, `promoteAfterSeconds` or `memoryStopFactor` is higher, since a higher factor stops a runaway later;
  - `minSlots` is above 1;
  - `adaptive` is false;
  - there is any `light` or `service` pattern, or any `workspaces` row;
  - there is any `pool` section at all.
- **Settings, Machine** shows each value in force, with its reason, such as "7 slots: 14 of 16 cores, 48 of 64 GB".

## The server pool (later)

This part extends placement.md and doesn't replace any of it. A chat still has one home at a time, moves by git bundle, and fails over as placement says. The pool adds three things: machines that sleep, one command running away from its chat, and a budget in money. Each box runs desk as a delegated service with the sandbox, so its own agents are fenced by the same cgroups.

### Shapes

1. **The always-on server.** This is placement's primary, cloud.md's box. Shared work runs there, such as chats that go on while you sleep, and its agents are fenced by cgroups.
2. **Standby boxes.** These are stopped Linux boxes with desk, the toolchains and warm caches on their disk. desk starts one when the local slots have been full for `overflowAfterSeconds`, and stops it after `idleMinutes` with no work.
3. **A machine per agent.** "Move to the pool" is placement's move, toward a box that is started first. It's useful for a long task that should have the cores to itself.
4. **Spot boxes,** as an option (`limits.pool.spot`).
5. **Mac boxes,** only on request (`limits.pool.mac`).

### Overflow

- **`overflow: "checks"`** sends heavy commands of kind check (tests, type checks, lints) that have network off to a box with free slots. The steps:
  1. The workspace goes to the box by placement's first copy, which asks once per folder.
  2. placement's save step puts the tracked and untracked files on `desk/<thread>`, applying the never-send list and the scan, and sends them as a bundle. Ignored files, `node_modules` among them, never travel.
  3. The box keeps one worktree per workspace between runs, so ignored folders such as `node_modules` stay there. Before each run it checks out the bundle's commit and removes untracked files that aren't ignored. Checks from one workspace take turns in it.
  4. When the lockfile's hash differs from the one the box last installed, as it does on a first run, the box first runs that lockfile's frozen install, such as `npm ci` for `package-lock.json`. It waits in the box's own line.
     - The install needs network, so it runs only after the box's own network ask (cloud.md, "Keyless doesn't mean unspendable"), shown in the chat once per lockfile change and with no Always. If you say no, the check waits for a slot here instead.
     - A workspace with no lockfile needs no install. One whose lockfile has no install in QP's list doesn't overflow.
  5. The box runs the command in its sandbox, in that worktree, with network off and the same budget variables.
  6. The output comes back as the tool's output. The first line says "Ran on box-1 (pool). Paths below are the box's."
  7. Files the command changed on the box are not brought back, and the result says how many.
- **A command with network on never overflows.** On a box, network reaches the box's model access and cloud role (cloud.md, "Keyless doesn't mean unspendable"). A yes given here, such as an Always rule, never stands for that, so the command waits for a slot here.
- **Builds and installs never overflow by themselves.** What they produce is needed where the chat runs, so for them the whole chat moves instead.
- **`overflow: "chats"`** also offers placement's move card for a chat whose commands have waited longer than `overflowAfterSeconds`.
- **Overflow is never silent.** The line's live text says "Starting box-1 (about $… an hour)" when a box starts, with the estimate coming from the provider package.

### Standby boxes and money

- **EC2.** A stopped instance's usage isn't billed, but its EBS volumes are. "Each time you transition an instance from stopped to running, you are charged per second when the instance is running, with a minimum of one minute per instance start."
  - Stopping erases instance-store data, so warm caches (`~/.cargo`, `~/.cache`, the Go build cache, `node_modules`) live on the gp3 root volume.
  - gp3 includes 3,000 IOPS and 125 MiB/s, and can be raised to 80,000 IOPS and 2,000 MiB/s at extra cost. A build box gets more than the base, as the owner sets in the create card.
- **exe.dev.** Standalone VMs (`new --standalone`) reserve their own vCPU and memory. They're metered at $0.105 per 2 vCPU / 4 GiB unit-hour, by the second.
  - `pause` stops the vCPU and memory meter. The disk stays, and the VM still counts toward the plan's limit.
  - exe.dev's sandbox page says a resume takes "about 3 seconds" and the VM is "not rebooted", so processes and warm caches survive. That makes these the quickest standby boxes.
  - VMs in the Personal plan's shared pool (2 vCPU / 4 GiB, up to 32 vCPU at higher tiers) share that pool. They add no cores per VM, so the pool doesn't use them for overflow.
- **Caps.**
  - `dailySpendUsd` limits today's estimated spend: running hours times each box's hourly estimate, plus starts. At the cap, desk starts no box, stops idle ones, and lets running commands finish. The line's text says "today's pool spend reached $5" and links to Settings.
  - `maxBoxes` limits the boxes running at once.
  - Activity shows each box's state, hours and cost today, and standby disk cost per month.

### Spot

- **The warning.** AWS gives a two-minute interruption notice. It appears in instance metadata as `spot/instance-action`, and AWS recommends checking "every 5 seconds".
- **What desk on the box does with it:**
  1. It takes no new work.
  2. It ends running commands with "Interrupted: box-1 is being reclaimed (spot)".
  3. Each chat homed there moves back through placement, at a step end if one comes within 60 s, or else by the failover path.
- **Nothing is lost.** The chat's events are already on the laptop, and its files travel by the save step. The model reruns what was cut.
- **Hibernate is never used for spot boxes.** AWS sends no two-minute warning for it.

### Mac boxes

- **What AWS requires.** EC2 Mac instances run only on Dedicated Hosts, "with a minimum allocation period of 24 hours before you can release the Dedicated Host". They are On-Demand only, and take 6 to 20 minutes to launch.
- **The card.** It shows the 24-hour minimum and its cost from the provider's estimate, and asks before allocating anything.
- **Release.** desk releases the host only once the 24 hours are up and the box has been idle for `idleMinutes`.

### Providers

These are cloud.md's `MachineProvider` packages. The pool adds three calls:
- `start(m)`, which starts a box and resolves when desk on it answers;
- `stop(m)`;
- `hourly(m)`, which returns `{runningUsd, stoppedUsdPerMonth, checked}`.

EC2 maps them to start, stop and spot options. exe.dev maps them to `resume`, `pause` and `resize` of standalone VMs.

### Sizing

| Project | Per concurrent build | Why |
|---|---|---|
| TypeScript, Python, Go | about 4 vCPU and 8 GB | type checks and test runners scale to a few workers |
| large monorepos | 8 vCPU and 16 GB | many packages build in parallel |
| Rust, C++ | 8 to 16 vCPU and 32 GB | compilers and linkers are CPU- and memory-hungry |

These are the owner's numbers. A fast disk and a warm cache matter as much as cores. QM checks the numbers against desk's own suite, and the box create card shows them.

## Cost and privacy

- **On one machine,** nothing leaves it. Metrics are local only, and no new route is unguarded.
- **Tokens.** The description paragraph adds about 90 tokens to each new thread's pinned tools, read from cache after the first request. The usage line adds about 20 tokens to each heavy result.
- **Money** applies only with a `pool` section, and stays under its daily cap. The prices quoted above are the providers' own, read on 2026-12-17. Shown prices always come from the provider package's dated estimate.
- **Code on boxes.** The provider can read what runs there (cloud.md decision 9). Overflow uses placement's never-send list and scan, and its first copy of a folder always asks.
- **The box's cloud role.** Network on a box reaches its model access and cloud role, so a command with network never overflows, and the install a box runs for overflow waits for the box's own network ask.

## Changes this spec asks of other specs

None of these files is edited here. Each change is made when its package is built, with the owner's yes.

| Spec or file | Change | Why |
|---|---|---|
| placement.md, the `command` signal | It calls `classify()` and fires on kinds build, check, install, migrate and service, instead of keeping its own list | One list |
| placement.md, moves | A move may target "the pool", which starts a box first (QT) | One machine per agent |
| cloud.md, `MachineProvider` | It gains `start`, `stop` and `hourly` (QN) | Standby boxes |
| cloud.md, the exe provider row | It names standalone VMs, their per-unit-hour price and `pause` and `resume` (exe.dev docs, 2026-12-17) | They add cores per VM; the shared pool doesn't |
| cloud.md, Increment 2's unit (`src/service`, a guard rail) | `Delegate=yes` | Hard caps on Linux |
| cloud.md, sync and backup | `metrics.db` is neither synced nor backed up | Local only |
| v0.1-plan.md | Rows for the usage cut, and the rest of pool.md in "Not in v0.1" (done 2026-12-18) | The plan had no row for it |
| `src/permissions/limits.ts` (a guard rail) | `Limits` gains `resources` and `pool` (QB1) | Settled rule 3: caps live there |
| `src/permissions/guard-rails.ts` (a guard rail) | `limitRails` gains the loosened and tightened rows for `resources` and `pool` (QB2) | Guard rails shows what the owner loosened |
| `src/sandbox/index.ts` (a guard rail) | `sandboxedSpawn` takes `{nice, cgroup}`, runs `nice` and `/bin/sh` by absolute paths, and decides `inPidNamespace` from the sandbox in use (QE1, QE3); `src/sandbox/cgroup.ts` is new (QE2) | Priority and caps, without a PATH lookup or a stray group signal |
| `src/tools/run-command.ts` and `newThreadTools` | The line, the variables, the usage line, `cores`, the description paragraph | The budget reaches the model |
| `src/types.ts` `ToolCtx`; `src/loop/calls.ts`; `src/loop/reply.ts` | `ToolCtx` gains `chat`, `status(text)`, which publishes `live.status`, and `yolo`. `runCall` sets them for each call; its `CallDeps` gains the bus's publish and a read of the chat's YOLO mode, which `reply.ts` passes (QD1, QD3) | The line's fairness key, the wait's text, and "YOLO never answers a budget card". Today a tool has none of them. |
| `src/types.ts` `OwnerAsk` and `PermissionDecision`; `src/loop/asks.ts`; `src/http/routes.ts` | A budget ask, `kind: "budget"`. Its `allow_always` writes `permissions.json`. Its third answer, Run with 2, is recorded as its own decision, `keep_budget`, which the answer route accepts only for a budget ask, and the tool learns which of the three answers came (QD3) | "Always for this project". Mapped to `deny`, the log would say a command that ran was refused. |
| `src/loop/retry.ts` | One counter call for each 429 or 529 retry | Rate limits in Activity |
| `src/types.ts` | The `pool.state` frame, and `display.pool` | The meter and the tool card |
| CLAUDE.md, "Bun-specific APIs" | `src/pool/probe/` and `watch.ts` use `bun:ffi`; the owner confirms them as process-watching code (open question 11) | The rule names three places |

## The desk invariants, checked

| Invariant | How it holds |
|---|---|
| 1. The log is the truth | Usage and waiting are on `tool.ended`, and raised budgets are versioned writes to `permissions.json`, like every cap. The line is in-memory request state, like cloud.md's outbox. Metrics are measurements kept beside the log, and nothing is rebuilt from them. |
| 2. Append-only | Nothing is rewritten. The description paragraph and `cores` reach new threads only, pinned at creation. |
| 3. The pure builder | Waiting changes nothing the builder reads. The usage line is recorded once in the result. `display` and `live.status` are never sent. |
| 4. One owner of reply state | The pool tracks commands and slots, never whether a thread runs. Activity reads that from reply.ts. |
| 5. Nothing growing with history on the request path | The line costs as much as its waiters. The probe and the watch run on timers. Metrics are written once a minute, off the path. Token counts come from a projection fed by published events. |
| 6. Security | The new routes are guarded, and the meter and Activity render text only. No model, peer, tool or repo file loosens a budget: cards are the owner's, `permissions.json` is out of the sandbox's reach, and the cgroup files are read-only inside it. A command's text decides only whether it waits: every class has a budget, which Linux caps and promotion counts on both systems, and `light` and `service` patterns are the owner's and show as loosened. On macOS a flag or a repo config can still use more cores than the budget; promotion counts it, but nothing slows it (The honest limits). The only new processes outside the sandbox are `nice` and the joining snippet's `/bin/sh`, each run by an absolute path from system folders, and each execs the sandbox at once. Metrics never leave the machine. |

## Packages

Each commit holds at most 150 lines of code and 150 of tests, with tests and typecheck green. The sizes are estimates, to re-plan before each wave.
- **Where the code lives.** Everything is in `src/pool/` and `src/web/packages/pool/`, registered through one list, plus `src/store/metrics.ts`.
- **Other files** are edited only where named.
- **Guard-rail edits** (QB1, QB2, QE1, QE2 and QE3) are made on `owner/` branches with the owner's yes. QE1 is done: the owner approved it on 2026-12-17.
- **Built, 2026-12-18:** QE1, QF1, QF2, QG1, QI1, QI2 (cut), QJ1, QJ2, QK1 (cut), QK2 and QL ("In v0.1: the usage cut"). The rest of those packages' tests and the commit sizes below are estimates from before they were built.

**One machine, first:**
- **QA: the classifier** (1 commit). `src/pool/classify.ts`, about 120 lines of code and 140 of tests.
  - Tests: every row of the table; compounds; wrappers; `sh -c`; patterns first; unknown is light; `jest -w 2` and `npm test -- -w 2` stay heavy while `vitest -w` is a service.
- **QB: budgets as limits** (3 commits).
  - **QB1:** `limits.ts` gains `resources` and `pool`, with zod and the defaults. A guard rail. About 60 and 80.
  - **QB2:** rows in Guard rails, loosened and tightened, in `src/permissions/guard-rails.ts`'s `limitRails`. A guard rail. About 50 and 60.
  - **QB3:** the Settings, Machine section. About 60 and 50.
  - Tests: a broken file falls back to the defaults; each loosening rule, a `service` pattern included; a per-folder row.
- **QC: slots and the line** (1 commit). `src/pool/slots.ts`, about 120 and 150.
  - Tests: cores and memory; clamping to the slots there are now, and again when the count changes; an 8-core request first in a 3-slot line runs with 6 once the commands before it end, and a 6-core one runs with 2 under `maxSlots` 1; fairness among chats; no backfill; Stop; pause; a drain.
- **QD: `run_command` with the pool** (3 commits).
  - **QD1:** classify, then wait, then run with the variables, then the usage line and `display.pool`, with `live.status` while waiting. `ToolCtx` gains `chat` and `status`, set in `calls.ts`. About 130 and 140.
  - **QD2:** `cores`, and the description paragraph at creation. About 60 and 70.
  - **QD3:** the budget card: `OwnerAsk`'s budget kind, its `keep_budget` answer through asks.ts and the answer route, `allow_always` writing `permissions.json`, and `ToolCtx.yolo`. About 130 and 140.
- **QE: priority and Linux caps** (3 commits, all guard rails).
  - **QE1:** `nice -n 10` in `sandboxedSpawn`, by an absolute path from system folders, and `inPidNamespace` from the sandbox in use rather than argv[0]. About 30 and 70.
    - Tests: a planted `nice` in the workspace's `node_modules/.bin` never runs; on Linux, no process group is signalled after a bwrap command ends.
  - **QE2:** `cgroup.ts`, tested against a fake cgroup folder: every command's files, light commands and services at the default budget, and promotion's read of `cpu.stat`. About 140 and 150.
  - **QE3:** the joining snippet, with `/bin/sh` and `nice` by absolute path, `Delegate=yes` in the unit, and the doctor line. About 70 and 90.
- **QF: the probe** (2 commits).
  - **QF1:** the macOS ffi reads and the Linux readers, with the Linux parsers tested on fixtures. About 140 and 100.
  - **QF2:** the 2 s timer, deltas, the hour ring, and desk's share. About 90 and 100.
- **QG: the watch** (2 commits).
  - **QG1:** the macOS tree sampling, with each command's set of processes, and the memory stop. About 100 and 100.
  - **QG2:** promotion in every class, and the processes left running when a command ends. About 70 and 90.
  - Tests: a child that calls `setsid` while its parent lives still counts; a heavy command over its cores counts at what it used; a service over the default budget is promoted; a leftover is listed.
- **QH: adaptive slots** (1 commit). `adapt.ts`, pure, with hysteresis. About 80 and 130.
- **QI: what you see** (2 commits).
  - **QI1:** the `pool.state` frame, the meter and the chat's mark. About 130 and 100.
  - **QI2:** the notice, with pause and lower. About 110 and 110.
- **QJ: metrics** (2 commits).
  - **QJ1:** `metrics.db`, the rollups, pruning and the loop monitor. About 110 and 120.
  - **QJ2:** the page's observers and the guarded route. About 90 and 90.
- **QK: Activity** (2 commits).
  - **QK1:** Now, Chats, Slots and the line, and Services. About 140 and 100. (v0.1 builds Now, Chats and Services by time alone, with no Slots and no Stop.)
  - **QK2:** the hour's graphs, and a usage projection per chat and model. About 140 and 120.
- **QL: rate limits and cost** (1 commit). The retry counter, and prices from the provider packages. About 60 and 80.
- **QM: calibration** (1 commit, plus runs). `scripts/calibrate.ts`, about 80 lines.
  - It runs desk's own suite with `bun test --parallel=N` for N of 1, 2, 4, 8, 16 and 32, up to each machine's vCPU count, on boxes of 4, 8, 16 and 32 vCPU and on this Mac.
  - It records wall time, CPU seconds and peak memory, to find where more workers stop helping.
  - It sets `coresPerCommand` and the sizing table, and is written up in `docs/uat/runs.md`.
  - The boxes cost a few dollars, which the owner approves first.

**The server pool, later:**
- **QN: provider calls** (3 commits). `start`, `stop` and `hourly`, then EC2 including spot, then exe.dev standalone VMs.
- **QO: standby boxes** (2 commits). `src/pool/boxes.ts`: start on demand, stop when idle, the spend cap and `maxBoxes`, and the Pool section of Activity.
- **QP: overflow of checks** (4 commits). The workspace's lasting worktree on the box, moved to the bundle's commit; the frozen install when the lockfile's hash changes, after the box's network ask; the remote run with output streamed back; and the result's first line. A command with network on stays here.
- **QR: spot** (2 commits). The 5 s metadata check on the box, then the way back through placement.
- **QS: Mac on request** (1 commit). The 24-hour card, and release only after the 24 hours.
- **QT: one machine per agent** (1 commit). "Move to the pool" through placement's move.

## Build order

QF1, QF2, QG1, QE1, QI1, QI2 (cut), QJ1, QJ2, QK1 (cut), QK2 and QL are built, in v0.1. Waves 1 to 3 below are what is left after v0.1, in the same order, minus those packages.

| Wave | Packages | Needs |
|---|---|---|
| 1, right after v0.1 | QA, QB1 (owner), QF1 and QM in parallel; then QC; then QD1 and QE1 (owner) | CF's process table (landed) |
| 2 | QD2, QD3, QB2 (owner), QB3, QF2, then QG1, QG2 and QH | 1 |
| 3 | QI1, QJ1, then QI2, QJ2, then QK1, QK2, QL | 2 |
| 4, Linux | QE2, then QE3 (owner) | cloud.md Increment 2 |
| later | QN, then QO, QR and QS, then QP and QT | cloud.md Increment 4, placement.md Increment 6 |

## Golden paths

The v0.1 rows are in `docs/uat/golden-path.md` ("v0.1 the pool's usage cut"), runnable against the code as built; the others are added as each package lands. **In v0.1** (macOS): G329, G333 and G336 to G341. The cut changes these rows, because it has no slots, no line, no budgets as limits and no Pause, and three of them were worded for things that aren't there:
- **G333** has no 4 GB budget to set. Nothing in `permissions.json` changes the budget, so it runs on the fixed default, which is 4 GB on an 8-core, 16 GB Mac. The rule and the 8 GB and 12 GB thresholds are the same.
- **G336** has no slot count. The amber state reads "busy" with the reason and each chat's cores, not "busy · 3 of 3 slots". Calm and strained are as written.
- **G337** has no Pause new builds or Resume: the notice shows once with See chats, and does not come back in the same spell. There is no "paused by you".
- **G338** has no "waiting". Chat A shows "2 cores", and chat B shows its own cores, since its command started at once.
- **G340** has Now, Chats, the hour's graphs, usage this month, Services and Rate limits, and has no slots or line. Services lists commands that have run over a minute, with no Stop.
- **G329** takes no pid from Activity, which shows none: the command's process is found with `ps`, and the chat's cores show on its mark.
- **G339** has no "metrics on and off": metrics have no switch. A desk with no running command is measured against an idle Bun process and the budget under "Always-on metrics", which is under 0.1% of a core for the sampler and the loop monitor.
- **G341** can't tell the fake model to answer 429: the fake model has no such turn. The check is `test/loop/rate-limit-count.test.ts`, or a real model that is being rate-limited (the owner's).
- The fake model never runs a command, so G329, G333, G338 and G340 need a model that calls tools.

The table's wording is the full spec's, except G329, G339 and G341, which say what v0.1 can do; `golden-path.md` has the cut's wording for the rest. The others are after v0.1. The scratch folder `~/ws-q` holds `burn.js N S`, which keeps N cores busy for S seconds, and `eat.js G`, which holds G GB. Its `package.json` runs `node burn.js 2 20` as `test`.

| Id | Pkg | Do | Expect |
|---|---|---|---|
| G320 | QC, QD | Set `maxSlots` to 1. In chats A and B, ask each to run `npm test`, at once. | B shows "Waiting for a slot: 1st in line" and starts when A's ends. B's tool card shows "waited about 20 s · 2 cores". B's raw result has "Used 2.0 cores on average" and no wait time. |
| G321 | QC | Repeat G320 and press Stop in B while it waits. | B ends with "Stopped while waiting for a slot. Nothing ran." No `burn.js` runs for B, and A carries on. |
| G322 | QC | With `maxSlots` 1, start three `/subtask run npm test` branches in chat A. Then ask chat B to run `npm test`. | B's run is second, right after A's first, not fourth: A's branches share A's place in line. |
| G323 | QD | Ask a chat to run `env \| sort`. | CMAKE_BUILD_PARALLEL_LEVEL=2, CARGO_BUILD_JOBS=2, GOMAXPROCS=2, RAYON_NUM_THREADS=2, OMP_NUM_THREADS=2, OMP_THREAD_LIMIT=2, PYTHON_CPU_COUNT=2 and PYTEST_XDIST_AUTO_NUM_WORKERS=2 are all set. MAKEFLAGS and MAVEN_ARGS are not. |
| G324 | QD, QB | In a new chat, ask for `npm test` with 6 cores. Allow once, then ask again. Then choose Always for this project. Then restore the earlier `permissions.json` version. | The card shows the slots and memory it would take. After Allow once, "Ran with 6 cores", and the next request asks again. After Always, no card, and Guard rails shows the folder's row as loosened. After the restore, the card is back. |
| G325 | QD | From chat A, message chat B to run its tests with 6 cores. | B's card names chat A and has no Always. |
| G326 | QD | In a YOLO chat, ask for 6 cores. | It runs at once with 2. The result says only the owner raises budgets, and Activity lists the request. |
| G327 | QG | Ask a chat to run `node burn.js 4 30`. | It starts at once as light. After about 10 s, Activity shows it promoted at 4 cores, and its result says so. "Treat `node burn.js` as heavy" adds a pattern, and the next run waits when slots are full. |
| G328 | QD | With every slot busy, ask a chat to run `npx vite`. | It starts at once and shows under Services in Activity, with its CPU. Stop ends it. |
| G329 | QE1 | While a chat's command runs, find its process with `ps -o pid=,ni=,command= -p $(pgrep -f 'node burn.js')` (Activity shows no pid), and run `ps -o ni= -p <desk's pid>`. | 10. desk's own process shows 0. |
| G330 | QE2 | On a Linux box running desk as a service, ask for `node burn.js 8 30` with a budget of 2. | It starts at once as light, and `top` never shows it above 200%: its cgroup caps it at the default budget from the start. After about 10 s it counts as heavy, and the result says it was held to 2 cores for most of the run. `/proc/<pid>/cgroup` ends in `agents/<id>`. |
| G331 | QE2 | On that box, with a default budget of 6 GB, run `node eat.js 20`. | It starts at once as light and ends "Stopped: it went over its 12 GB memory cap". Other chats' commands and desk keep running. |
| G332 | QE3 | Start desk from a terminal on Linux and run `desk doctor`. | It says hard caps are off, why, and how to turn them on. Commands still run at nice 10 with the variables. |
| G333 | QG | On a 16 GB Mac, run `node eat.js 30` with a 4 GB budget. | The meter turns red, and the command stops with the memory message within one 2 s sample of the rule applying: over 8 GB once memory pressure is warn or swap has grown by 1 GB, or over 12 GB. |
| G334 | QH | On a laptop with work waiting, unplug the power, then plug it back in. | Within 10 s, "on battery" and half the slots. A minute after plugging in, back to full. Running commands are never stopped. |
| G335 | QH | Outside desk, hold memory until pressure is warn, then release it. | "memory is low", with half the slots; then back after 60 s. |
| G336 | QI1 | Watch the meter idle, during three builds, and while memory is held. | "calm" in grey, "busy · 3 of 3 slots" in amber, then "strained · memory nearly full" in red. Each is readable in greyscale. |
| G337 | QI2 | Stay strained for 3 minutes. Press Pause new builds, then Resume. | One notice. While paused, the line holds and the meter says "paused by you"; Resume lets it go on. The notice doesn't come back in the same spell. |
| G338 | QI1 | While chat A runs a build and chat B waits, look at the list and both headers. | A shows "2 cores", and B shows "waiting". |
| G339 | QJ | Use desk for 10 minutes, then check `metrics.db`, `lsof -i -P` and desk's idle CPU over 5 minutes with no command running, next to an idle Bun process. | Rows for each minute. Only the loopback listener appears. The extra is read against the budget: under 0.1% of a core for the sampler and the loop monitor (metrics have no switch, so there is no on and off). |
| G340 | QK | Open Activity with three chats working. | Each chat's state, slots and the line, services, today's tokens per chat and model, and the last hour's graph with the builds in it. |
| G341 | QL | Run `bun test test/loop/rate-limit-count.test.ts` (the fake model can't answer 429). On a real model that is being rate-limited, send a message. | The test passes: two 429s count twice for that model. On a real model, Activity's Rate limits row shows the count for that model. |
| G342 | QM | Run the calibration. | `runs.md` holds wall time against workers for each box size and this Mac, and `coresPerCommand` matches the knee, or is changed to match it. |
| G343 | QO | Set a `pool` section with one EC2 standby box, and keep slots full for 30 s. | "Starting box-1 (about $… an hour)". The check runs there, and the box stops after 15 idle minutes. Activity shows its hours and cost. |
| G344 | QP | Overflow `npm test` to a fresh box-1. Then change `package-lock.json` and overflow it again, then once more with nothing changed. | The first run asks for box-1's network, with no Always, runs `npm ci`, then the tests, and its first line says it ran on box-1. After the lockfile change it asks and installs again; with nothing changed it goes straight to the tests. Local files are untouched, and a file the test wrote on the box is counted, not brought back. |
| G345 | QO | Set `dailySpendUsd` to the amount already spent today. | No box starts. The line says the cap was reached and links to Settings. |
| G346 | QR | On a spot box, fake the metadata's `instance-action`. | The running command ends "Interrupted: box-1 is being reclaimed (spot)". The chat goes on on the laptop, and the model reruns the command. |
| G347 | QS | Ask for a Mac box. | The card shows the 24-hour minimum, its cost and 6 to 20 minutes to start. Nothing is allocated until Allocate. |
| G348 | QT | Press "Move to the pool" in a chat. | A box starts, placement's card moves the chat, and Bring back works. |
| G349 | QN | Pause and resume an exe.dev standalone box from Settings, Machines. | It resumes in seconds. While paused it shows "disk only". |
| G350 | QP | With a `pool` section, allow `npm test` with network on, Always. Keep the slots full for 30 s, then ask a chat to run `npm test` with network. | It waits for a slot here and runs here. box-1 runs nothing for it, and no box network ask appears. |

## Done means

**For v0.1,** the usage cut: QF1, QF2, QG1, QI1, QI2 (cut), QJ1, QJ2, QK1, QK2, QL and QE1 are merged one at a time with `bun test` and `bun run typecheck` green, and G329, G333 and G336 to G341, as `docs/uat/golden-path.md` words them, pass on this Mac and are logged in `docs/uat/runs.md`. **After v0.1,** the full spec:

- QA to QM are merged one at a time, with `bun test` and `bun run typecheck` green after each, and every commit within 150 lines of code and 150 of tests. The owner has applied QB1, QB2 and QE1 to QE3 on `owner/` branches.
- G320 to G342 pass in Chrome on the installed binary: on macOS, except G330 to G332, which pass on a Linux box. All are logged in `docs/uat/runs.md`.
- QM's runs are written up, and `coresPerCommand` and the sizing table follow them.
- Later, QN to QT are merged with cloud.md's Increment 4 and placement's Increment 6, and G343 to G350 pass.
- The changes listed above are made in those specs, with the owner's yes, and `show-docs` has run.

## Checked (to fill in while building)

- That bwrap's `--ro-bind / /` covers the cgroup2 mount, so `/sys/fs/cgroup` is read-only inside the sandbox.
- Whether Node (`os.availableParallelism`), the JVM and Rust's `available_parallelism` see the command's `cpu.max` inside bwrap.
- That `kern.memorystatus_vm_pressure_level` reads 1, 2 and 4 on Apple silicon and Intel, matching the dispatch levels.
- That `nice` is allowed to run under the macOS sandbox profile, since it sits outside the profile but runs the wrapper.
- Which controllers `user@.service` delegates on current Ubuntu LTS and Debian stable, and that `Delegate=yes` on desk's user unit passes them on.
- That `memory.peak` exists on the kernels boxes run.
- How long an EC2 box takes from stopped to desk answering, and an exe.dev resume, to set `overflowAfterSeconds`.
- Physical cores, power and throttle counters on a Linux laptop.
- Event Timing and Long Tasks in the browsers the owner uses.
- The adaptive thresholds, against QM's runs and a week of metrics.

## Open questions, with recommendations

1. **Backfill,** where a smaller command starts while a bigger first one can't. Recommendation: not at first. Count in Activity how often a big request blocks the line, then decide.
2. **`taskpolicy -c utility` on top of `nice` on macOS.** Recommendation: measure it in QM on Apple silicon. Ship `nice` alone until it's shown to help without moving builds to efficiency cores.
3. **Disk priority.** Recommendation: `io.weight` on Linux once a systemd release delegates `io` to user units, which today's `user@.service` doesn't. On macOS, nothing until measured.
4. **One make jobserver for all of desk.** GNU make 4.4 and later default to a FIFO jobserver, and ninja 1.13 can join one, so compile jobs across every command could share one pool of tokens. It is passed in `MAKEFLAGS`, so it too would turn one-job makes parallel. Recommendation: later, only if QM shows budgets leaving cores idle, and only for projects the owner opts in.
5. **Loop delay at 100 Hz while a reply runs.** It costs 0.566% of a core, measured, and catches every stall. Recommendation: turn it on if the 4 Hz figures miss stalls the owner feels.
6. **Services that outlive their command.** Today `run_command` kills the command's whole tree on exit, and its timeout is at most 600 s. Recommendation: a spec of its own. Until then a dev server lives only as long as its command.
7. **Where prices live.** Recommendation: each provider package declares prices with the date checked. Activity says "estimated" and shows that date.
8. **Logical or physical cores.** Recommendation: logical, as tools and cgroups count them. QM checks whether the Intel Mac's hyperthreads make 2 a fair default there.
9. **A cap on waiting.** Recommendation: none. Stop and Activity are enough; revisit after a month.
10. **Hard caps for a desk started from a terminal on Linux,** by wrapping it in `systemd-run --user --scope -p Delegate=yes`. Recommendation: `desk doctor` suggests it, and desk never does it itself.
11. **Where `bun:ffi` may live.** CLAUDE.md keeps Bun-specific APIs in `src/store/`, `src/http/` and process-spawning code. Recommendation: count `src/pool/probe/` and `watch.ts` as process-watching code, with the owner's yes.
12. **Overflowing builds, not just checks.** Recommendation: no. Move the whole chat, so what the build produces is where the chat runs.
13. **Stop or hibernate for EC2 standby boxes.** Recommendation: stop. Hibernate must be enabled at launch, bills while stopping, and gets no spot warning.
14. **Duty cycling on macOS.** Stopping and continuing a command's processes in turn, as cpulimit does, caps its CPU without root. In review, a busy process used 1.00 cores, and 0.50 with SIGSTOP and SIGCONT every 50 ms. It stalls the processes' timers, I/O and network too, so tests with timeouts may fail. Recommendation: not at first. Measure in QM whether it keeps a hot Mac usable without failing tests.

## Sources

Read on 2026-12-17 unless marked as local:
- Linux:
  - cgroup v2: https://docs.kernel.org/admin-guide/cgroup-v2.html
  - PSI: https://docs.kernel.org/accounting/psi.html
  - `/proc/meminfo`: https://docs.kernel.org/filesystems/proc.html
  - power supply class: https://docs.kernel.org/power/power_supply_class.html
  - sched(7): https://man7.org/linux/man-pages/man7/sched.7.html
- systemd:
  - delegation: https://systemd.io/CGROUP_DELEGATION/
  - `user@.service.in`: https://raw.githubusercontent.com/systemd/systemd/main/units/user@.service.in
  - systemd-run(1): https://www.freedesktop.org/software/systemd/man/latest/systemd-run.html
  - systemd.resource-control(5): https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html
- Apple:
  - the tuning guide: https://developer.apple.com/documentation/apple-silicon/tuning-your-code-s-performance-for-apple-silicon
  - local: `taskpolicy(8)`, `nice(1)`, `pmset(1)`, and the MacOSX14.4 SDK headers `sys/resource.h`, `libproc.h`, `libkern/OSThermalNotification.h`, `IOKit/ps/IOPowerSources.h`, `dispatch/source.h` and `notify.h`
- Build and test tools:
  - GNU make: https://www.gnu.org/software/make/manual/html_node/Options_002fRecursion.html and https://www.gnu.org/software/make/manual/html_node/POSIX-Jobserver.html
  - CMake: https://cmake.org/cmake/help/latest/envvar/CMAKE_BUILD_PARALLEL_LEVEL.html
  - Ninja: https://ninja-build.org/manual.html
  - Cargo: https://doc.rust-lang.org/cargo/reference/config.html
  - rustc tests: https://doc.rust-lang.org/rustc/tests/index.html
  - Rust `available_parallelism`: https://doc.rust-lang.org/std/thread/fn.available_parallelism.html
  - Go 1.25: https://go.dev/doc/go1.25
  - `cmd/go`: https://pkg.go.dev/cmd/go
  - Rayon: https://docs.rs/rayon/latest/rayon/struct.ThreadPoolBuilder.html
  - libgomp: https://gcc.gnu.org/onlinedocs/libgomp/OMP_005fNUM_005fTHREADS.html
  - nproc: https://www.gnu.org/software/coreutils/manual/html_node/nproc-invocation.html
  - Python: https://docs.python.org/3/using/cmdline.html
  - pytest-xdist: https://pytest-xdist.readthedocs.io/en/stable/distribution.html
  - Maven: https://maven.apache.org/configure.html
  - Gradle: https://docs.gradle.org/current/userguide/build_environment.html
  - Jest: https://jestjs.io/docs/cli
  - Vitest: https://vitest.dev/config/maxworkers
  - local: `bun test --help`, Bun 1.4.5
- The browser:
  - https://developer.mozilla.org/en-US/docs/Web/API/PerformanceEventTiming
  - https://developer.mozilla.org/en-US/docs/Web/API/PerformanceLongTaskTiming
- AWS:
  - instance states and billing: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-lifecycle.html
  - spot notices: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/spot-instance-termination-notices.html
  - Mac instances: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-mac-instances.html
  - gp3: https://docs.aws.amazon.com/ebs/latest/userguide/general-purpose.html
- exe.dev:
  - https://exe.dev/pricing
  - https://exe.dev/docs/standalone-vms
  - https://exe.dev/docs/pools
  - https://exe.dev/deploy/sandbox
- Local measurements: Bun 1.4.5 probes on the 8-core Intel Mac from isolation.md, covering cost per probe, ffi read times and `resourceUsage()` with waited-for grandchildren.

## Not in this spec

- GPUs.
- Windows.
- Limits on model calls: thinking is never capped, and the existing `btw` and `peers` limits stay.
- CPU caps on macOS. Stopping and continuing a command's processes would cap it without root, but stalls their timers, I/O and network too (open question 14).
- Long-lived services (open question 6).
- Placing chats across machines beyond overflow: placement.md decides where a chat lives.

## Review log

**2026-12-17, review** against `docs/principles.md`, the specs this one extends and the code on main. Each finding and what changed:

1. **A command's text could escape every budget.** Services took no slot, were never promoted and had no `cpu.max` on Linux. `npx jest -w 2` read as a watcher, though Jest's `-w` is `--maxWorkers`; a build in a script named `start` read as a dev server; and a `service` pattern exempted commands without showing as loosened. Fixed: the class decides only whether a command waits; every command has a budget, which Linux caps; promotion covers every class; `-w` means watch only for `tsc`, `mocha` and `vitest`; a `service` pattern counts as loosened; row 6 says what still escapes on macOS.
2. **On macOS a heavy command could run far over its slot.** A `-j16` on the command line, or a worker count in a repo file, beats every jobs variable, and promotion re-counted only light commands. Fixed: a heavy command past its own cores counts at what it uses, and the honest limits and the result line name the causes. Not fixed: on macOS nothing slows a command that is already running.
3. **`MAKEFLAGS` and `MAVEN_ARGS` turned serial builds parallel.** make and Maven run one job at a time by default, so every plain `make` and `mvn`, light commands' included, ran in parallel, and a Makefile that isn't safe in parallel failed only inside desk. For make, a `-j` on the command line also beats `MAKEFLAGS`, so that variable never lowered anything. Fixed: neither is set, and the model is told `make -jN` and `mvn -T N` (G323).
4. **The line could stall for every chat.** Requests were clamped to capacity, but grants follow the adaptive count, so with no backfill an 8-core request first in a 3-slot line, or a 6-core one under `maxSlots` 1, was never granted. Fixed: a request is clamped to the slots there are now, and again whenever the count changes; the card counts them too.
5. **`nice`, and the cgroup snippet's `sh`, first in the argv broke two sandbox properties.** `inPidNamespace` came from argv[0], so on Linux `killLeftovers` would signal a process group id that may be reused, and `nice` by bare name was looked up through a PATH resolved against the workspace. Fixed: both run by absolute paths from system folders, `inPidNamespace` comes from the sandbox in use, and QE1 tests both.
6. **Overflow could hand a box's cloud role to a command with network on.** Fixed: a command with network on never overflows (G350).
7. **A process could leave its command on macOS.** One that calls `setsid` and outlives its parent left the session the watch followed, and kept running after the command ended. Fixed: the watch keeps a set of pids per command and adds their children at each sample, and Activity lists leftovers. Not fixed: a double fork between two samples is still missed, as the honest limits say.
8. **Two macOS statements weren't true.** Stopping and continuing processes caps CPU without root, and the memory stop fires at pressure warn or 1 GB of swap growth, up to one 2 s sample late, not "before the machine swaps". Fixed: both now say what is true, duty cycling is open question 14, and G333 expects what the rule does.
9. **Overflowed checks had no dependencies.** The save step never sends ignored files, so a fresh box had no `node_modules`. Fixed: the box keeps one worktree per workspace, and runs a frozen install whenever the lockfile's hash changes, after the box's network ask (G344).
10. **Three golden paths failed by the specs' own rules.** G322 used side questions, which can't run tools; G330 and G331 expected caps that light commands didn't have. Fixed: G322 uses `/subtask` branches. With finding 1's caps, G330 and G331 hold as written, and now say the command starts as light.
11. **QB2 edits a guard-rail file,** `src/permissions/guard-rails.ts`, but wasn't listed among the `owner/` branch edits. Fixed: QB2 is the guard-rail part alone, and QB3 is the Settings, Machine section.
12. **QD couldn't be built from the files it named.** A tool's context has no chat id, status publisher or YOLO mode, and a yes-or-no ask would log "Run with 2" as a refusal. Fixed: the changes table names them, with a `keep_budget` decision, and QD has three commits.
