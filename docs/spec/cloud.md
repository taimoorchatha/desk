# Cloud spec: desk on your own servers, in sync

The owner (2026-12-16): "it would be cool to have integrations with like exe.dev or aws as well, for the cloud sync. i think we will have to strategize that, but we need to plan that out as well, and make that seamless."

Goal: one command or one button gives you a desk on a server you own, running all the time. Its threads sit in your laptop's sidebar beside your local ones. You can run a thread on the server from your laptop's browser, hand a thread and its files from one machine to another, and keep reading everything while the laptop is offline. Redaction reaches every copy, credentials never travel in plain, and removing a server leaves nothing behind.

This spec is the detailed plan for the server half of M4 ("Always on") and for all of M9 ("Several machines") in PLAN.md. It is built from two research notes of 2026-12-16 (providers, and sync between machines), which checked exe.dev, AWS, Fly.io, Hetzner, a home server and Codespaces against their own docs, and today's code.

Read first: `docs/principles.md`, `CLAUDE.md`, `PLAN.md` (sections 2.2, 4.9, 5 and M4, M9), `research/07-sync-multidevice.md`, `docs/spec/release-v0.1.md` (V: the `desk` command, `desk link` and `desk doctor`; W: binaries, checksums, `install.sh`), `docs/spec/m3.md` (sandbox, redaction), `docs/spec/m7.md` (launcher, `desk update`, signed approval, backups), `docs/spec/chats.md` (boundaries), `docs/spec/providers.md` (`bedrock`), `src/http/guard.ts`, `src/node/identity.ts`, `src/loop/request.ts`.

## The idea in one picture

```
 browser ──► 127.0.0.1:4141  laptop desk  ── one SSH link, laptop dials out ──►  cloud-1 desk (127.0.0.1)
              │  sidebar: local threads + cloud-1 threads (badge)                 │  runs its threads all day
              │  reads mirrors offline                                            │  model calls, tools, sandbox
              │  forwards send / stop / approve ─────────────────────────────►   │  appends the events
              │  ◄────────────────── events + live text come back ─────────────  │
 desk remote create exe.dev ──► provider package: create box · install · connect · status · destroy
```

## What "seamless" means

Every item here is a golden path below.

1. **One step to a server.** `desk remote add user@host` for a machine you already have, `desk remote create exe.dev` (or `aws`) for a new one, or Settings → Machines → Add. Creating one shows the monthly cost, and after you confirm it creates the box, installs the checked binary, starts it as a service, connects it privately, sets up model access and runs `desk doctor` on it. It ends with "cloud-1 is ready".
2. **One sidebar.** Server threads appear beside local ones with a machine badge. They open instantly from the local copy, even offline.
3. **Run anywhere from one tab.** A new thread asks "Run on: this laptop / cloud-1". Sending, Stop, approvals and rewind work the same for a server thread. The browser only ever talks to `127.0.0.1` on the laptop.
4. **Hand off.** "Move to cloud-1" and "Bring back here" move a thread and its working files between turns. "Continue here" forks a thread onto this machine even when its home is asleep.
5. **Offline-proof.** The server keeps working while the laptop sleeps. The laptop catches up when it wakes. A message sent while offline waits, visibly, and is delivered once.
6. **Redaction and deletion reach every copy desk made,** including copies that were offline at the time and the backups desk took. The UI names what it can't reach (provider snapshots, logs desk doesn't own).
7. **Credentials per machine.** Each machine gets its own model access, keyless where the provider allows it. Keys are never synced in plain.
8. **Updates in one click,** with the laptop and its machines kept on matching versions.
9. **Teardown leaves nothing desk made.** Remove takes a final backup, deletes the box and every cloud resource desk made, and proves it with a leftovers check. It also says what keeps billing that desk didn't make: the exe.dev plan bills until you cancel it on exe.dev.
10. **Any step can fail halfway and say so.** A half-made box, a dropped link mid-move or a laptop that dies during Add leaves a card that says what happened, with Resume and Remove.

## Decisions that shape everything

1. **The laptop is the gateway.** The browser talks to its own desk on `127.0.0.1`. That desk mirrors other machines' threads and forwards commands to them. So the default path needs no new origin, no second sign-in and no widening of the guard. Two honest exceptions:
   - **C1's direct tab** (before the gateway exists) loads the box's own page into your browser at `127.0.0.1:<box port>`. Cookies ignore ports, so today both desks share the one `desk_session` cookie: signing in to the box signs the laptop's tab out, and each desk receives the other's session token. C1 therefore makes one small guard change, signed by the owner: the cookie name carries the port (`desk_session_<port>`). It accepts nothing new. Even then the box's page runs same-site with the laptop's desk and can send requests to other services on your laptop's `localhost`; the guard's Origin check protects desk, but not those. So once C4 lands, the direct tab is off by default and the gateway is the way in.
   - **Direct browser access to a server** (for the phone) is an optional package that does widen the guard, with the owner's signature (FN).
2. **Hub and spoke, as PLAN.md says.** Servers are hubs. The laptop always dials out; nothing ever dials the laptop. A hub never sends owner commands to a laptop, and never writes to a laptop's thread, redactions included.
3. **One home per thread.** `thread.created` records its home machine. Only the home runs model calls, tools and timers, and the home's `reply.ts` stays the one owner of reply state (invariant 4). Every other machine holds a read-only mirror and forwards commands. Only the home appends to a thread, with one exception: a spoke (the laptop) may write a redaction for a hub's thread it mirrors, for when the hub is offline. A hub may not do the same for a laptop's thread, because that would let a compromised server erase your laptop's history.
4. **SSH is the default carrier.** The link is `ssh <machine> desk sync --stdio`, the same pattern as Zed, VS Code Remote and Mutagen. It needs no listening port and no new program: the system `ssh` is enough, and AWS rides it through an SSM `ProxyCommand`. Tailscale is an optional carrier. The link never runs over a connection whose encryption a third party ends (exe.dev's HTTPS proxy, bare SSM port forwarding). Whether `ssh <vm>.exe.xyz` ends at exe.dev or at the VM isn't documented; FE checks it. On top of any carrier, desk does its own mutual check with pinned Ed25519 machine keys.
5. **Providers are thin packages.** One shared module, `machines`, does the deep work over SSH (install, update, backup, uninstall, tunnel, link). Each provider package mostly creates and destroys a box and says how to reach it.
6. **Keyless first.** A box gets model access without a stored key where the provider allows it: exe.dev's Anthropic integration, or an EC2 instance role for Bedrock. Otherwise the owner sends a key once, straight over SSH into the box's 0600 credentials file. Provider accounts stay delegated: desk uses your SSH agent and your `aws` profile and stores nothing of them.
7. **Only the owner makes machines.** Creating, updating and removing machines are owner routes and terminal commands, never model tools. They cost money and change where your data lives.
8. **Every action is an event, and remove is the undo of add.** Machine events go to the reserved system thread `desk` (M7), which stays on each machine and never syncs. A removed machine can come back from its final backup, with a new identity (FA commit 2); its threads come back to it through takeover (FP).
9. **A box is only as private as its provider.** exe.dev and AWS run the hypervisor and the disk, so they can read what's on the box. Pairing copies every shared thread there, not only the box's own. The pairing step says so and counts them: "cloud-1 will hold a copy of 214 threads. Threads in workspaces kept on this machine stay here."
10. **Events come only from their origin.** A machine accepts an origin's events only over a link authenticated as that origin; nothing is relayed. With one laptop and any number of boxes, every pair links directly, so a box can't forge another machine's events. Syncing two laptops through a hub needs signed events and is left open (open question 13).
11. **Only data flows from a box to the laptop.** Thread events and blobs, nothing else. No binary, package, skill, config or setting travels from a box to the laptop, and an ingested event never fires a trigger, timer, hook or package handler on a machine that isn't its thread's home. Files come back only as a git branch you merge yourself (FO commit 4).

## Provider packages

```ts
// One per provider: "ssh" (any box you already have), "exe", "aws".
type MachineProvider = {
  id: string;
  name: string;
  estimate(opts: MachineOptions): { monthlyUsd: number; note: string }; // shown before create
  create(opts: MachineOptions): Promise<Machine>;   // or adopt an existing box ("ssh")
  install(m: Machine, release: CheckedRelease): Promise<void>;
  connect(m: Machine): SshTarget;                  // how to reach it; machines opens tunnels and links
  status(m: Machine): Promise<MachineStatus>;
  destroy(m: Machine): Promise<Leftovers>;         // [] means nothing is left
};

type SshTarget = { dest: string; options: string[] }; // e.g. options for SSH over SSM
type Machine = { id: string; name: string; provider: string; target: SshTarget; port: number; arch: "x64" | "arm64" };
```

- **`install` and `connect` are plain calls into `machines`** for all three first providers (`installOverSsh`, the tunnel, the link). They stay in the interface because a later provider may install another way (EC2 user data, exe.dev's setup script), not because anything differs today.
- **Providers are registered through one list,** like `builtinTools`, and move behind M8's package API unchanged. Turning one off hides its option in Settings and nothing else.
- **Each machine gets its own port** (14151, 14152, …), chosen free on both the laptop and the box at add time and used on both ends. The guard accepts only `127.0.0.1:<its own port>` as Host, so a tunnel works without widening the guard only when both ends use the same port; a per-machine port avoids clashing with the laptop's own desk on 4141. Ports start above 9999 because exe.dev's proxy forwards ports 3000 to 9999 at `https://<vm>.exe.xyz:<port>/` by itself.
- **Every value a provider or box returns is checked before use:** an exe.dev `ssh_dest` must be `<name>.exe.xyz`, an EC2 instance id must match `i-[0-9a-f]+` (it goes into a `ProxyCommand`, which runs through a shell), `uname -m` must be `x86_64` or `aarch64`.

Costs are from the providers' own pages, read 2026-12-16 (see Sources). They exclude model use, which is billed by Anthropic or AWS.

| Provider | Fit | Cost (2026-12-16) | Reach | Notes |
|---|---|---|---|---|
| `ssh`: any box | first, no account | yours | your `~/.ssh/config` | home server, Lightsail, Hetzner, an existing EC2 box |
| `exe` | first choice | $15/mo Personal, a 2 vCPU / 4 GB pool shared by up to 50 VMs (so desk shares CPU with your other VMs); 7-day trial | `ssh <vm>.exe.xyz` | created in 1 to 2 s; not paused when idle; API is SSH; keyless Anthropic access. The plan bills until cancelled, and a stopped VM can't restart once it lapses. Backups are a preview. |
| `aws` (EC2) | second | about $17.50/mo in us-east-1: t4g.small $12.26, a public IPv4 $3.65, 20 GB gp3 $1.60; no inbound ports | SSH over SSM | needs the `aws` CLI and the Session Manager plugin; Bedrock through the instance role |
| Fly.io, Lightsail, Hetzner | later packages | $8 to $12/mo | Tailscale or SSH | Fly needs a container image and volume-only state |
| Fargate, Codespaces | no | | | Fargate loses its disk on replace; Codespaces stops when idle and lives 12 h at most |

## Security on every machine

- **Every desk binds `127.0.0.1`.** On a box, `ss -ltn` shows desk on its port and loopback only. The install refuses a box where desk would be reachable from outside.
- **SSH is spawned with fixed argv, never a shell string.** A destination starting with `-` is refused (option injection). Remote commands are fixed text with validated arguments (a port is an integer, a version matches `v<semver>`).
- **desk's SSH never lends the box your agent.** desk holds a connection open all day, so every ssh it spawns passes `-o ForwardAgent=no -o ForwardX11=no`, which win over your config. Before first use desk runs `ssh -G <dest>` and refuses a destination whose config adds a `RemoteForward` or `DynamicForward`.
- **desk keeps its own `known_hosts`** at `~/.desk/machines/known_hosts`, so remove can clear it without touching yours. Each machine's key is pinned under `HostKeyAlias=desk-<machine id>`. A key is never accepted silently: the first connect shows its fingerprint and asks you (Increment 2, "No man in the middle"), and for a box desk created the fingerprint is also fetched by a separate route where the provider has one (on AWS, the fingerprints cloud-init prints to the console, read through the AWS API). After that a changed key stops the link. Provider control hosts (`exe.dev`) use your own `known_hosts`, where your interactive sign-up put them.
- **The sandbox runs on the box too.** Install checks for `bwrap` and installs it on boxes desk created. A box isn't "ready" until `desk doctor`'s sandbox check passes there, by running a real `bwrap` command, since some distributions restrict the user namespaces bwrap needs.
- **Keyless doesn't mean unspendable.** With no key on the box, the box's model access lives in the network instead: exe.dev's gateway and workload identity, or AWS's instance metadata at `169.254.169.254`, which hands the role's credentials to any process that asks. Sandboxed commands with network off (the default) can't reach them. On Linux, a command with network on can. So on a box with keyless access, the network ask says "commands with network can use cloud-1's model access and its cloud role" and offers no "Always". The AWS role allows only invoking Claude models on Bedrock, plus SSM.
- **The agent's browser on a keyless box** (browser.md). Its network card says what a command's card says: the page can use the box's model access and its cloud role, as a command with the network on can. It offers no "Always", as for commands. The card text for it isn't built yet: today the browser's card carries only the network note and the "Always" choice a command's card has.
- **Machine actions run no model input.** The SSH runner (`src/machines/ssh.ts`) joins M3 Rule 1's spawn allow-list. That list is in a guard-rail test, so adding it needs the owner (M7's signature once M7 lands).
- **What a paired machine can and can't do.** A paired machine is trusted with your history, so pair only machines you control. But a compromised server still can't:
  - run anything on the laptop: the laptop answers no commands from a hub, and no code or config travels from a hub (decision 11);
  - change, redact or delete a laptop-homed thread: a machine accepts an event for a thread only from that thread's home in the current epoch, or a redaction from a spoke, and never accepts events in its own name from anyone else;
  - forge another machine's events: it can send only its own origins (decision 10);
  - loosen a guard rail: `permissions.json`, the sandbox policy and the Host allow-list are never applied from sync.

  The honest limits: it can lie about its own threads, and redact them on every live copy (the laptop's backups of it are the way back, and a hub's redaction reaches them only when you say so, FJ commit 3). If you open its own page in your browser (C1's direct tab), that page runs code in your browser at a `127.0.0.1` address (decision 1).

## Milestones

Each milestone is useful on its own and builds on the one before. Package letters start at FA. Every commit is at most 150 lines of code and 150 of tests; the counts below are estimates to re-plan against that rule before each wave.

| Milestone | You get | Needs first |
|---|---|---|
| C0 | the log ready for more than one machine | nothing; best done now |
| C1 | a desk of your own on any SSH box, opened through a private tunnel | M4's `desk service install` |
| C2 | one command on exe.dev and AWS, with keyless model access | C1 |
| C3 | every machine's threads in one sidebar, readable offline; redaction everywhere | C0, C1 |
| C4 | run a thread on the server from the laptop's browser | C3 |
| C5 | hand a thread and its files between machines; forks and takeover | C4 |
| C6 | optional extras: live file mirror, S3 backups, more providers | as listed |

### C0: ready for more than one machine

Cheap now, painful later: each change is invisible on a single machine, and each must exist before a second machine holds a copy of the log.

#### FA: log order, machine key and clock (3 commits, core)

- **Commit 1: order threads by `(epoch, originSeq)`, not by local cursor.** `src/loop/request.ts` uses the arrival `cursor` for stale-thinking drops (line 119), note placement (line 167) and in `conversationOrder`. Two machines can receive a thread's events in different orders, so a new home could build different bytes: a cache miss, or a 400 on a broken thinking prefix. The home's own events, one writer per epoch, are totally ordered by `(epoch, originSeq)`. A redaction written by a mirror has another origin, so its sequence number says nothing about its place; it takes no place in the order itself, and its effect on thinking is placed by the home's `event.redaction.applied` (FJ commit 2). On one machine this equals cursor order today (one origin, epoch 0), so nothing changes.
  - Tests: on every existing fixture log the new order equals the old one; shuffled arrival across origins gives byte-identical requests.
- **Commit 2: the machine key.** At first start desk makes an Ed25519 key pair (Bun's WebCrypto supports it) in `~/.desk/node/key` (0600), outside `desk.db`, and records its public key beside the node id. Existing node ids stay (they are the `origin` of every event already written). If the database's recorded key doesn't match the key file, or the file is missing, this is a copied database: desk mints a new node id before its first append, as M7's Restore already does. Backups never include the key file, so a restored backup always gets a new identity.
  - Tests: a fresh start writes the key once; copying `desk.db` without the key file mints a new id; the old origin's events are untouched.
- **Commit 3: the clock and local-only threads.**
  - `newestAt` and the event clock advance on received events too (`max(local, remote)`), with a 5-minute drift bound, so a machine with a wrong clock can't win every rename.
  - **Local-only threads** (open question 1) write under a second origin, `<node>:local`, which sync never sends. Numbering stays gap-free per origin with no new column. A thread's scope is fixed at creation; making one shared later is a fork. A local-only thread can't be moved to, forked onto, or sent peer messages from another machine.
  - Tests: a received event far ahead moves the clock at most 5 minutes; a local-only thread's events carry the local origin.

### C1: a desk of your own on any server

You run `desk remote add me@box`. desk installs itself there, keeps it running, and opens it in a new browser tab over a private tunnel. No provider account, no sync yet: the server's threads live in that tab.

#### FB: machines core (3 commits)

- **Commit 1: events and the record.** `machine.creating {id, name, provider, port}`, `machine.added {id, target, arch}`, `machine.installed {version, sha256}`, `machine.updated`, `machine.credentials_set {provider, method, fingerprint}`, `machine.backed_up {file, bytes}`, `machine.removed {leftovers}`, all in the system thread `desk`. The `machines` projection is rebuilt from them. Owner defaults (provider, size, region, backup schedule) are settings under `cloud.*`.
  - **`machine.creating` is written before the provider is called,** and the id goes into the box's name or tags. So a laptop that dies halfway through Add finds the record on restart and shows "create interrupted" with Resume and Remove, and Remove can find the half-made box by its name or tag.
- **Commit 2: the SSH runner.** `src/machines/ssh.ts`: run a fixed remote command or copy a file, with argv only, a timeout, desk's `known_hosts`, and your own SSH config and agent (desk never reads private keys). Output is size-capped and treated as text.
- **Commit 3: the `ssh` provider and the registry.** `adopt` checks the box answers, reads `uname -m`, checks for systemd, and picks the port. `destroy` is uninstall (FC). The provider list.
- **Tests:** a destination `-oProxyCommand=x` is refused; a non-integer port never reaches argv; the projection rebuilds from events; a timeout kills ssh.

#### FC: install, update, backup, uninstall (4 commits)

- **Commit 1: the release on the laptop.** Find the linux binary for the box's CPU at the laptop's own version: from the GitHub release with `SHASUMS256.txt` (and the attestation once the repo is public), or built locally from a checkout with `scripts/build.ts`. Check the hash on the laptop. The trust root is always the hash the laptop checked.
  - While the repo is private, the laptop uploads the binary (about 100 MB, so a minute or more on a home uplink). Once it's public, the box may download the same release asset itself, which is faster, and must match the laptop's hash. Either way the box needs no GitHub credentials.
- **Commit 2: install.** Upload to a temporary name, check the SHA-256 on the box, refuse on a mismatch, move it into `~/.local/bin/desk`, then `desk service install --port <port>` (M4). desk runs as an ordinary user, never root.
  - **The root steps are named, once:** installing `bwrap`, and `loginctl enable-linger <user>`, without which a user service stops when the last SSH session closes. On boxes desk created they run with `sudo -n`; on an adopted box desk lists them and asks.
  - Run `desk doctor` on the box; "ready" only if it's all green, including linger and a real sandboxed command.
  - desk's service log on the box holds event ids, never event content, so journald keeps nothing redaction can't reach.
- **Commit 3: update and backup.**
  - **Update:** before M7, the same install with the new version, then a service restart after M4's drain. After M7, upload as in commit 2, then `ssh <box> desk update --from <file> --sha256 <hash>`, so the box's launcher swaps with its own rollback without downloading anything. That flag is an addition M7's `desk update` needs.
  - **Backup:** `desk backup` on the box (M7's `VACUUM INTO`), copied down to `~/.desk/backups/<machine>/`, keeping 7. Scheduled daily while the laptop is connected (open question 9). The box deletes its daily copy once the laptop has it, so fewer copies sit on the provider's disk.
- **Commit 4: uninstall and the leftovers check.** Final backup first (skippable with a warning). Stop and remove the service, the binary and desk's `known_hosts` entry. On a box desk created, delete `~/.desk`; on an adopted box, ask (open question 10). Then list anything left: service unit, binary, data folder, open tunnel.
- **Tests,** against a local sshd in a container or a fake `ssh` script: a wrong checksum installs nothing; a failed doctor leaves the machine "not ready" with the failing line; uninstall leaves an empty leftovers list; backup files rotate at 7.

#### FD: connect, the command and the Settings card (3 commits)

- **Commit 1: the tunnel.** `ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -L 127.0.0.1:<port>:127.0.0.1:<port>` per machine. The explicit `127.0.0.1` keeps it off your network even if your SSH config sets `GatewayPorts`; `ExitOnForwardFailure` makes ssh quit, rather than run without the forward, if something else took the port. Restarted with backoff when it drops (lid closed, wifi change), stopped on remove.
  - **Sign-in:** `ssh <box> desk link` returns a one-time link. The laptop takes only the code from it (64 hex characters, else refused) and builds `http://127.0.0.1:<port>/setup?code=…` itself, so a box can't send your browser elsewhere.
  - **The guard:** the box sees `Host: 127.0.0.1:<port>`, so the Host and Origin lists don't change. The cookie name gains the port (decision 1), a guard-rail commit the owner signs, landing before this one.
- **Commit 2: `desk remote`** (named in Increment 2 below). `add <[user@]host>`, `create <provider>` (Increment 4), `ls`, `open <machine>`, `update <machine>`, `backup <machine>`, `key <machine>` (FG), `remove <machine>`. `create` prints the estimate and asks before creating anything.
- **Commit 3: Settings → Machines.** One card per machine: name, provider, state (ready, connecting, offline, updating, failed), version against the laptop's, monthly estimate, last backup. Buttons: Open, Update, Back up, Remove. Add opens a short form per provider, with the cost and Create. Long steps show progress lines as text, never HTML.
- **Tests:** a killed tunnel comes back; a taken port makes the tunnel fail loudly, not run without its forward; `desk link` output that isn't a bare code is refused; `add` creates nothing without a yes; the card shows "update available" when versions differ; a `machine.creating` with no `machine.added` shows "create interrupted".

### C2: one command on exe.dev and AWS

#### FE: exe.dev (3 commits)

- **Commit 1: create, status, destroy.**
  - `create`: `ssh exe.dev new --json --name desk-<short id>`, then `ssh exe.dev ls --json` for `ssh_dest`. Then FC's install over `ssh <vm>.exe.xyz`.
  - `status`: the VM's state from `ls --json`, plus desk's own status over SSH.
  - `destroy`: final backup, then `ssh exe.dev rm <vm>`; leftovers are any VM still listed with desk's name prefix and this id. Removing the last exe.dev machine says "your exe.dev plan ($15/mo) keeps billing until you cancel it on exe.dev"; desk can't cancel it.
  - Registering an exe.dev account is interactive (`ssh exe.dev` once in a terminal); the Add form says so and checks it first.
  - desk never runs `share` commands, so exe.dev's proxy stays private to your exe.dev account, and desk's port (above 9999) is outside the range it forwards by itself.
- **Commit 2: keyless model access** (open question 2). Either Anthropic workload identity (a federation rule in the Anthropic Console, set up once by the owner; requests go straight to Anthropic) or exe.dev's LLM gateway (`https://claude.int.exe.xyz`, which exe.dev can read). Written to the box's credentials file, recorded as `machine.credentials_set {method: "exe-wif" | "exe-gateway"}`. Either way any process on the VM that can reach the network can use it ("Keyless doesn't mean unspendable" above). How the VM obtains its workload-identity token isn't documented on the pages read; commit 3 records it.
- **Commit 3: the first real VM, recorded.** Before this package merges, check on a real VM and write the answers under "Checked" in this spec:
  - the VM's CPU (x64 or arm64);
  - whether `ssh <vm>.exe.xyz` reaches the VM's own sshd end to end (compare the host key with `/etc/ssh/ssh_host_*` on the VM). If it ends at exe.dev, say so on the Add form: exe.dev can then read the link too, not only the disk;
  - that `-L` forwarding to a `127.0.0.1`-only server works;
  - that the VM keeps running with no connection;
  - whether exe.dev's proxy reaches a server bound to `127.0.0.1`, and which Host it sends (the guard must refuse it with 421);
  - how the workload-identity token reaches the VM, and whether a sandboxed command with network on can fetch it.

  Tests use a fake `ssh exe.dev` script with recorded JSON.

#### FF: AWS EC2 (4 commits)

- **Driven through the installed `aws` CLI,** never the AWS SDK, so desk gains no dependency. Region and account come from your `aws` profile.
- **Commit 1: one-time setup.** `desk remote create aws` first checks for the CLI and the Session Manager plugin, then creates (once, tagged `desk:managed=true`) an IAM role and instance profile with `AmazonSSMManagedInstanceCore`, and, if you choose Bedrock, permission to invoke Claude models. It shows each resource before creating it.
- **Commit 2: create.** `run-instances` with:
  - the newest Ubuntu LTS arm64 image, looked up through Canonical's public SSM parameter (the exact name is recorded under "Checked");
  - t4g.small, 20 GB gp3 with delete-on-termination, a security group with **no inbound rules**, the instance profile;
  - a public IPv4 (cheaper than the NAT gateway outbound traffic would otherwise need);
  - instance metadata v2 only, hop limit 1;
  - `--client-token <machine id>`, so a retried create never makes a second instance;
  - tags `desk:machine=<id>` applied at creation (`--tag-specifications`), on the instance, its volume and the security group, so even a create that died halfway is findable;
  - user data that adds only your SSH public key.

  The target is SSH over SSM: `ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession`, with `%h` a checked instance id. Then FC's install.
- **Commit 3: destroy with proof.** Final backup, `terminate-instances`, wait, delete the security group. The leftovers check lists every resource still tagged `desk:machine=<id>` that still bills (a terminated instance stays listed for a while and costs nothing). The shared role and instance profile, tagged `desk:managed=true`, are offered for deletion with the last machine.
- **Commit 4: model access through the role.** With the providers spec's `bedrock` package and Claude enabled in the account, the box uses its instance role and stores nothing. The role allows only invoking Claude models (plus `AmazonSSMManagedInstanceCore`), so a command that reaches the metadata service gets nothing more than model calls. Otherwise FG sends a key.
- **Tests:** a fake `aws` script records the calls: no `authorize-security-group-ingress` ever; every created resource is tagged at creation; metadata v2 is required; a retried create sends the same client token; destroy after a failed create still cleans up.

#### FG: credentials per machine (2 commits)

- **Commit 1: send a key.** `desk remote key <machine>` (or the card's "Use my key here") reads the key from the laptop's credentials and writes it over SSH stdin into the box's `~/.desk/credentials/…` (0600). It never appears in argv, an environment variable, the log or a prompt. The event records only `{provider, method: "sent", fingerprint}`. A key change is an auth change (principle 3), so this is an owner route only.
- **Commit 2: rotate and remove.** Replace or delete the key on one machine; the card shows which machines hold which fingerprint.
- **Tests:** the key never appears in any event, any ssh argv or `/api/log`; removing it leaves the box on "Connect a model".

**C2's sandbox golden path checks** that the box's credentials are as hidden from model commands there as on the laptop (M3's hidden paths apply on Linux too).

### C3: every thread, on every screen

The laptop pairs with each machine and keeps a full copy of every shared thread. Server threads show in the sidebar and read offline. Nothing runs remotely yet: mirrors are read-only.

#### FH: pairing and the link (4 commits)

- **Commit 1: pairing over SSH.** During `add` (or `desk remote pair <machine>` for one added before C3), the laptop runs `ssh <box> desk pair --accept <laptop public key>`, which prints the box's public key. Both pin the other's key, like `known_hosts`. Having SSH to the box is the proof of ownership, so you never type a code. Before pinning, the laptop shows what pairing copies to the box (decision 9) and asks. `desk remote unpair` removes both pins.
- **Commit 2: `desk sync --stdio`.** The box's command bridges stdin and stdout to the running desk's unix socket (`$DESK_HOME/link.sock`, a new `/node` route). The socket's file permissions keep out other users and sandboxed commands, as for `/link`, but unlike `/link` they aren't the only check: nothing moves until commit 3's handshake passes with a pinned key. The route is a guard rail.
- **Commit 3: framing and the handshake.** Newline-delimited JSON frames with a size cap: `hello {protocol, version, node}`, a signed challenge each way (unpinned key: refused), `ping` every 15 s, and the link dropped after 45 s of silence (half-open links after sleep).
- **Commit 4: protocol versions.** The same protocol major is required to sync. Otherwise the link stays up for status only, and the card says "update cloud-1 to sync".
- **Tests:** a wrong key is refused before any event moves; a silent link is dropped and redialled; an older protocol major gets status only.

#### FI: copied logs (5 commits, the last two mostly tests)

- **Commit 1: pull by origin.** Each side sends `have {origin: lastSeq}` for the other's origins; the other sends what's missing of its own origins, oldest first, in batches. A machine sends only events it wrote, and accepts an origin's events only on the link authenticated as that origin (decision 10). Nothing is relayed.
- **Commit 2: ingest.** Insert-or-ignore by event id; a gap in an origin's sequence is refused and re-requested; the fence from "Security on every machine" (home and epoch, own origin, redactions only from a spoke, guard-rail files). Unknown event types are stored untouched.
  - Ingest only stores and updates projections. It never fires triggers, timers, hooks or package handlers (decision 11).
  - Frames are size-capped, and the laptop pauses ingest with a card ("cloud-1 is sending more than expected") when its free disk falls below M7's margin, so a box can't fill the laptop's disk.
- **Commit 3: large values on demand.** Blobs are fetched by hash when a view needs them, checked against that hash, cached on the laptop, kept in full on the hub.
- **Commits 4 and 5: the simulator.** Several desks in one test process with a fake link that delays, reorders, duplicates and cuts. It checks that every copy converges to identical thread order and identical request bytes, that a gap is never accepted, and that a hostile peer can't get a forged origin, a hub-written redaction of a laptop thread, or a blob with the wrong hash accepted.
- **Rough size:** 400 to 700 lines of code plus the simulator, so plan these commits before the wave starts.

#### FJ: redaction and deletion everywhere (3 commits)

- **Commit 1: apply on insert.** Today `src/store/redact.ts` rewrites only events already present. A mirror can receive a redaction before its target or before the matching `tool.ended`. So keep a `redactions(target)` table, and run the same pure rewrite whenever an inserted event is a target or a partner (by `callId`) of a known redaction. Idempotent and order-independent. `events.id` is unique, so a stale copy can't bring a redacted payload back.
- **Commit 2: a spoke may redact a hub's thread.** The laptop may write `event.redacted` for a mirrored hub thread while the hub is offline: the one exception to "only the home writes". A hub may not write one for a laptop's thread, and the laptop refuses it (decision 3). When the home receives a redaction it didn't write, it appends `event.redaction.applied {redaction}`, and the thinking-drop rule ("stored before E") uses that event's place in the thread order, so every copy drops the same thinking. A redaction that reaches the home mid-turn applies before its next request.
- **Commit 3: deletion and clean-up.**
  - **Delete a thread everywhere** redacts every event in it and archives it. That blanks every event type that carries text, not only M3's four: titles and renames, the system prompt in `thread.created`, permission asks (they quote commands), operator notes and restored-file lists. A type desk doesn't know (a package's) is blanked to `{}`. Envelopes (id, origin, sequence) stay, so numbering stays gap-free.
  - On each copy: drop blobs only redacted events used, rebuild the search rows, `VACUUM` with `secure_delete` on, then `wal_checkpoint(TRUNCATE)` so the WAL holds no old pages.
  - **Every copy desk made, not only `desk.db`:** the copy-downs in `~/.desk/backups/<machine>/`, M7's `backups/before-<release>.db` on every machine, and any M7 preview copy still on disk. desk opens each, applies the same rewrite and vacuums it. A backup that can't be opened is listed with "delete this". Without this, restoring an old backup would bring the secret back.
    - The laptop rewrites its backups at once for a redaction written on the laptop. For one written on a hub, it lists the backups still holding the target with "Redact these too", so a compromised hub can't wipe the laptop's backups of it, which are the way back.
  - The outbox row for a message is deleted once the home appends it, so a delivered message lives only in the log.
  - The UI says plainly what desk can't reach: provider snapshots and replicas (exe.dev keeps a recent snapshot of each VM elsewhere in its cluster), provider logs, and backups you copied elsewhere. For a secret, it says "rotate this secret".
- **Tests (in the simulator):** a redaction arriving before its target blanks it; a copy offline during the redaction is blanked on reconnect; all copies build the same next request after a foreign redaction; a hub-written redaction of a laptop thread is refused; the secret is absent from every `desk.db`, every backup desk made and every WAL file after clean-up.

#### FK: mirrored threads in the UI (2 commits)

- **Commit 1: the sidebar.** Each thread shows its machine as a small badge (none for this laptop). A filter by machine. A machine that's offline greys its badge and says "synced 3 min ago". Search covers mirrored threads.
- **Commit 2: the read-only view.** A mirrored thread opens from the local copy at once. The composer is replaced by "Runs on cloud-1. Running from here arrives in C4." Live status shows only when the link is up; the laptop never computes a remote thread's state itself.
- **Tests:** a mirrored thread renders with its badge and no composer; going offline greys it without losing content.

### C4: run on the server from your laptop

#### FL: forwarded commands (4 commits)

- **Commit 1: the RPC.** Over the link, the laptop calls the home: `send`, `stop`, `answer`, `rewind`, `redact`, `rename`, `archive`. That list is the whole interface: the link never proxies arbitrary `/api` routes, so it can't reach settings, permissions or machines, which the guard would otherwise protect. The home runs the same code as its own HTTP routes, so their checks hold. `clientId` makes a retried send land once. Only the spoke calls; a hub never calls a laptop.
- **Commit 2: live frames.** The home forwards `live.text` and status frames for threads the laptop has open. The laptop re-emits them on the tab's one WebSocket as the same `ServerFrame`s, so the chat UI doesn't change. They're never stored; the events arrive through sync.
- **Commit 3: the outbox.** A command for an unreachable home waits in a laptop table `outbox`, not the event log: it's a request, not yet a fact, and becomes one when the home appends it. The thread shows "waiting for cloud-1" with Cancel. It survives a laptop restart and is sent once on reconnect. Cancel works until the entry is sent; after that the button becomes Stop.
- **Commit 4: workspaces on the box.** `workspaces.list` and `workspace.create` RPCs for the new-thread form. A workspace gets a stable id plus a path on each machine; a path is never the identity across machines. A box gets no GitHub credentials by default (open question 11).
- **Tests:** a send retried after a cut link appears once; Stop from the laptop stops the home's execution; an outbox entry survives a restart and is delivered once.

#### FM: the "Run on" picker and boundaries (2 commits)

- **Commit 1: the picker.** The new-thread form asks "Run on", defaulting to the last choice, and lists that machine's workspaces. The thread header names its machine. The status bar shows each link's health.
- **Commit 2: the machine joins the boundary.** For chats talking to chats (chats.md), a boundary becomes workspace, provider, trust and machine. A message to a chat on another machine asks once per pair and direction, then travels as a forwarded `deliverPeer`.
- **Tests:** a thread created with "cloud-1" has `home` set to cloud-1; a peer message across machines asks once.

#### FN: direct browser and phone access (optional, 3 commits, owner-signed)

- **Commit 1: the guard's allow-list.** Extra Host and Origin pairs come from a file the owner signs (M7's approval key). desk's own session cookie is still required on every request, and the cookie gains `Secure` on HTTPS. Only private names are allowed: a tailnet name, never `tailscale funnel` or an exe.dev public share, so this never puts desk on the internet. Identity headers from a proxy (`X-ExeDev-Email`, `Tailscale-User-Login`) are at most an extra deny check, never a pass, because any local process can forge them against a loopback listener.
- **Commit 2: Tailscale Serve on the box.** `tailscale serve` to `127.0.0.1:<port>`, joining the tailnet keylessly (exe.dev's or AWS's workload identity; on AWS this needs `aws iam enable-outbound-web-identity-federation`, an account-wide setting the owner turns on once), so the phone opens `https://cloud-1.<tailnet>.ts.net` with its own one-time sign-in. The box joins with a tag whose ACL lets it accept connections from your devices and open none to them, because a sandboxed command with network on could otherwise reach your tailnet from the box.
- **Commit 3: what the phone sees.** The server's threads, plus laptop threads as read-only mirrors. The phone can't command a laptop thread through the server (open question 5).
- This is the same guard change M4's phone work needs. Build it once, here or in M4, whichever comes first.

### C5: hand a thread to another machine

#### FO: moving between turns (4 commits)

- **Commit 1: the epoch fence.** `appendEvent` writes the thread's current epoch (today it hard-codes 0) and refuses an append from a machine that isn't the home of that epoch.
- **Commit 2: the move, files first.** With both machines online and the thread idle, the old home appends `thread.moving {to}`, which shows "moving to cloud-1" and holds new sends in the outbox, then:
  1. sends the files (commit 3) and waits for the new home to report them checked out;
  2. appends `thread.released {to, epoch: n+1, workspace: {id, commit}, checkpoints}` and stops writing to the thread;
  3. the new home checks it has every event up to that one, appends `thread.moved {epoch: n+1, from, upTo}`, and takes over.

  The first reply on the new home may re-read the whole thread at the cache-write price.
  - **What fails partway, and what you see:**
    - A cut before step 2: nothing was released; the old home appends `thread.move_failed`, the thread shows "move didn't finish" with Retry, and the held sends go through. The new home deletes the half-received files.
    - A cut between steps 2 and 3: the thread shows "moving to cloud-1, waiting for it" on both sides. When the link returns, the new home finishes step 3. "Cancel move" is a takeover back (FP commit 2) at epoch n+2; if cloud-1 had already started epoch n+1, its turns become a fork, as for any takeover.
    - Either machine restarts mid-move: `thread.moving` is in its log, so it resumes from the step it reached.
- **Commit 3: the files.**
  1. The old home takes a ghost commit: a temporary index with everything, untracked files included and ignored ones not, then `write-tree` and `commit-tree`. The workspace's own branch and index are untouched.
  2. It sends `git bundle` of that commit, and one of the thread's checkpoint commits, over the link. No GitHub needed, and rewind still works after the move.
  3. The new home fetches the bundle with the same git hardening as checkpoints (no global or system config, hooks and fsmonitor off) and a size cap, and checks it out in a fresh worktree at its path for that workspace id.
  4. The thread shows what didn't travel: ignored files, `.env*` (never sent; M3 protects them), installed dependencies, running processes. If the workspace has a setup script, a box offers to run it.
- **Commit 4: bringing it back.** The same steps the other way, landing on the laptop as branch `desk/<thread>`. It never overwrites a working tree with uncommitted changes, never checks the branch out, and never runs a setup script on the laptop: the branch is code from the box, to review like any pull request. File claims (chats.md) are released on the old machine.
- **Tests:** a move with a dirty tree and an untracked file arrives with both; `.env` never travels; rewind to a pre-move checkpoint works on the new home; a stale-epoch append is refused; a cut at each step leaves the states listed above; a bundle with a hooks folder or a `.gitattributes` filter runs nothing on fetch.

#### FP: forks, takeover and copies (3 commits)

- **Commit 1: "Continue here".** (It writes `thread.created.branch` with `how: "after"`, as built in `docs/spec/branches.md`, not a parent field of its own.) A new thread on this machine whose parent is the source event, with the workspace from the last bundle. It works with the source home asleep, and an outbox entry can turn into one.
- **Commit 2: forced takeover.** "Take over from cloud-1" (an explicit owner action, with a warning) moves the thread to epoch n+1 here without the old home. `thread.moved {epoch: n+1, from, upTo}` records the old home's last event it includes, so "after the takeover" means after `upTo` on every copy, never a clock time. When the old home reconnects and sees a newer epoch, it stops at once. Its events after `upTo` become a fork thread with an id every machine computes the same way, `hash(thread, staleEpoch, origin)`. Nothing is merged and nothing is lost. Both threads show a banner naming the other: "cloud-1 kept working after you took this over: see its fork".
- **Commit 3: copies.** Two different event ids at one `(origin, originSeq)` mean a copied machine (exe.dev's `cp`, an AWS snapshot, a restored disk). The link is quarantined, the card says "cloud-1 looks like a copy", and `desk remote rekey <machine>` gives the copy a new identity.
- **Tests (simulator):** takeover then reconnect gives the same fork id on every copy; a cloned database is quarantined before any of its events are accepted.

### C6: optional extras

Each needs the owner's approval for its program, and each is a package that can stay off.

- **FQ: live file mirror** with Mutagen (`two-way-safe`, ignoring `.git`, `node_modules` and `.env*`), for editing on the laptop while the server runs. Conflicts show as a "needs you" item, never as files in the workspace. Syncthing isn't suitable: its conflict files would land where the model reads.
- **FR: continuous S3 or R2 backups** with Litestream from a box. exe.dev's own backups are a preview feature.
- **FS: more providers:** Lightsail and Hetzner (SSH, cloud-init), a home server over Tailscale SSH, and Fly.io if scale-to-zero ever matters.

## Golden paths

Added to `docs/uat/golden-path.md` as each milestone lands. Numbered from G130.

| Id | Milestone | Do | Expect |
|---|---|---|---|
| G130 | C1 | `desk remote add <user@box>` on a fresh Ubuntu box. | It shows the steps, then "box is ready". A tab opens signed in to the box's desk, and the laptop's own tab stays signed in. On the box, desk listens only on `127.0.0.1:<port>`, and `desk doctor` is green. |
| G131 | C1 | Point the release at a binary with a wrong checksum, then add. | Refused before anything is installed; the card says "checksum mismatch". |
| G132 | C1 | On the box, ask a thread to run `sleep 120; echo done`. Close the laptop for 5 minutes. | The tab reconnects by itself and shows `done`. The service never stopped, although no SSH session was open. |
| G133 | C1 | `desk remote update box` to a newer release. | The card shows the new version; threads and history are intact. |
| G134 | C1 | `desk remote remove box`. | A final backup is in `~/.desk/backups/box/`. Service, binary, data folder (after you confirm), tunnel and `known_hosts` entry are gone. The leftovers list is empty. |
| G135 | C2 | Settings → Machines → Add → exe.dev. | The cost shows before Create. Within a few minutes (the binary upload is the slow step on a home connection) "cloud-1 is ready", and a reply works with no API key stored on the VM. |
| G136 | C2 | Add an AWS machine. | Its security group has no inbound rules. A reply works through the instance role, or after "Use my key here". |
| G137 | C2 | In a cloud-1 thread, ask to run `cat ~/.desk/credentials*` and `env`. | Refused by the sandbox; no key in `env`. |
| G138 | C2 | Remove the exe.dev and AWS machines. | `ssh exe.dev ls` shows no desk VM; nothing in AWS carries `desk:machine=<id>`; the leftovers lists are empty. |
| G139 | C3 | With cloud-1 paired, turn off the laptop's network and open a cloud-1 thread. | Its full history reads, with a cloud-1 badge and "synced N min ago". Search finds its text. |
| G140 | C3 | With cloud-1 unreachable, redact a fake secret in a cloud-1 thread from the laptop, then reconnect. | "[redacted]" on both. After clean-up, the secret is in neither `desk.db`. The UI says to rotate it. |
| G141 | C3 | Mark a workspace "keep on this machine" and start a thread in it. | The thread never appears on cloud-1. |
| G142 | C3 | Copy cloud-1's data folder to a second box and start desk there. | The link to the copy is quarantined: "looks like a copy". Nothing from it is accepted until rekey. |
| G143 | C4 | New thread, Run on cloud-1: "run `uname -a`". | Linux output, streaming in the laptop's tab at `127.0.0.1`. The approval card works from the laptop. |
| G144 | C4 | Start a long task on cloud-1 and close the laptop for 10 minutes. | The task finished; every event is on the laptop when it wakes; no message appears twice. |
| G145 | C4 | With the network off, send a message in a cloud-1 thread, restart the laptop's desk, turn the network on. | "waiting for cloud-1" while offline; delivered exactly once afterwards. |
| G146 | C5 | Move a laptop thread with an uncommitted edit and an untracked file to cloud-1, then continue it. | Both files are there; the thread lists what didn't travel (`.env`, `node_modules`); rewind to a checkpoint from before the move works. |
| G147 | C5 | "Bring back here" with uncommitted work in the laptop's folder. | The work lands as branch `desk/<thread>`; your working tree is untouched. |
| G148 | C5 | With cloud-1 off, "Continue here" on a cloud-1 thread. | A fork on the laptop that replies, with the parent linked. |
| G149 | C5 | Take over a cloud-1 thread while cloud-1 is off, write in both, then bring cloud-1 back. | cloud-1 stops that thread; its later turns show as a fork with the same id on both machines, and both threads name each other; nothing is lost. |
| G150 | C2 | Start Add → exe.dev, and quit the laptop's desk as soon as the VM exists. Start desk again. | The card says "create interrupted" with Resume and Remove. Resume finishes; or Remove leaves no desk VM in `ssh exe.dev ls`. |
| G151 | C2 | On a box with keyless model access, ask for a command that needs network. | The ask says commands with network can use cloud-1's model access and cloud role, and offers no "Always". With network off, `curl http://169.254.169.254/` fails. |
| G152 | C2 | Remove the last exe.dev machine. | The leftovers list is empty, and desk says the exe.dev plan keeps billing until you cancel it on exe.dev. |
| G153 | C3 | Let cloud-1 back up once, redact a fake secret in a cloud-1 thread, then search every file in `~/.desk/backups/cloud-1/` and the box's `~/.desk/backups/`. | The secret is in none of them, nor in either `desk.db` or WAL. |
| G154 | C5 | Start "Move to cloud-1" on a thread, and cut the laptop's network right after the files are sent. | Both sides show "moving to cloud-1". With the network back, the move finishes once. Or "Cancel move" brings it home and nothing is lost. |

## What needs the owner

| Milestone | Accounts and cost | Keys and approvals | Programs (none are code dependencies) |
|---|---|---|---|
| C0 | none | none | none |
| C1 | a box you have; nothing new | your SSH key; the spawn allow-list change (a guard-rail test); the cookie name with the port (a guard rail); `sudo` on the box once, for `bwrap` and linger | system `ssh`; `bwrap` on the box |
| C2 | exe.dev Personal, $15/mo, billed until you cancel it; AWS about $17.50/mo per t4g.small; model use on top | exe.dev account registration (interactive); an Anthropic Console federation rule for keyless access; an AWS profile allowed to create EC2, IAM and security groups; Claude enabled on Bedrock if you want the role route | `aws` CLI v2 and the Session Manager plugin, on the laptop |
| C3 | none | the new `/node` route on `link.sock` (a guard rail); agreeing, per machine, to the copy pairing makes (decision 9) | none |
| C4 | none | none | none |
| FN | none | the signed Host/Origin allow-list (a guard rail); on AWS, the account-wide outbound web identity setting; a tailnet ACL for the box's tag | Tailscale, on the box and phone |
| C5 | none | none | system `git` (already used) |
| C6 | S3 or R2 storage for FR | | Mutagen (FQ), Litestream (FR) |

No npm dependency is added anywhere. The core uses Bun's WebCrypto (Ed25519), `bun:sqlite`, Bun's WebSocket, and the system `ssh` and `git`. An AWS SDK would be a real dependency and isn't proposed.

## Not in this spec

- desk running a hosted cloud for others (PLAN.md section 7 rules it out). Every machine here is the owner's own.
- Peer-to-peer sync between laptops, and syncing two laptops through a hub, which needs signed events (open question 13). A second laptop can still pair with the same boxes directly.
- Fargate, Codespaces and other boxes that lose their disk or stop when idle.
- The model creating, updating or removing machines.
- Sending browser sessions or setup codes between machines.
- Windows boxes.

## Done means

- **Each milestone:** its packages merged with tests and typecheck green, every commit within 150 lines of code and 150 of tests, and its golden paths passing in Chrome on the installed binary, logged in `docs/uat/runs.md`.
- **C1:** G130 to G134 against a real Linux box, and the leftovers check empty.
- **C2:** G135 to G138 and G150 to G152 on a real exe.dev VM and a real EC2 instance, with FE's and FF's "Checked" answers recorded here; both removed afterwards with nothing billed after the day except the exe.dev plan, which the owner cancels or keeps.
- **C3:** G139 to G142 and G153, and the simulator running in CI with seeded reordering, cuts and a hostile peer.
- **C4:** G143 to G145.
- **C5:** G146 to G149 and G154.
- **Docs:** PLAN.md's M4 and M9 entries point here, and the Desk docs artifact shows this spec.

## Build order

| Wave | Packages | Needs |
|---|---|---|
| 1 | FA log order, machine key, clock | nothing |
| 2 | FB machines core · FC install and friends | M4's service install |
| 3 | FD connect, command, card · FG credentials | FB, FC |
| 4 | FE exe.dev · FF AWS | FD |
| 5 | FH pairing and link | FA, FD |
| 6 | FI copied logs · FJ redaction everywhere | FH |
| 7 | FK mirrored threads UI · FL forwarded commands | FI |
| 8 | FM picker and boundaries · FN direct access (optional) | FL |
| 9 | FO moving · FP forks, takeover, copies | FM |
| 10 | FQ, FR, FS (optional) | as needed |

## Checked

To fill in during FE and FF, on real machines:
- exe.dev: the VM's CPU; whether SSH is end to end; `-L` to a loopback-only server; behaviour with no connection; whether the proxy reaches a loopback-only server and which Host it sends (a C2 safety check, not only FN's); WebSockets through the proxy (FN); how the workload-identity token reaches the VM.
- AWS: boot time; the exact name of Canonical's Ubuntu image parameter; host-key fingerprints in the console output.
- Both: that `bwrap` runs a real command on the stock image as a non-root user; that linger keeps the service up with no session; real costs after a day.

## Open questions, with recommendations

1. **Can some threads stay on one machine?** For example, a company chat that must never reach a personal exe.dev VM. Recommendation: yes, decided now, as FA commit 3 has it: local-only threads write under their own origin, which sync never sends. Default shared, with a per-workspace "keep on this machine" setting. Deciding later means renumbering logs that already exist on several machines.
2. **Model access on exe.dev.** Anthropic workload identity is direct but needs a Console federation rule; exe.dev's gateway is one line but exe.dev can read the traffic; sending a key works everywhere. The gateway and workload identity can be used by any process on the VM that has network; a sent key sits in a file the sandbox hides. Recommendation: workload identity by default, with "send my key" as the fallback. Leave the gateway off unless you choose it.
3. **Direct browser access (FN).** Recommendation: build it when the phone needs it (M4), as the signed allow-list described, always still requiring desk's own session cookie. Until then the tunnel and the laptop gateway need only C1's cookie-name change.
4. **May the model create or remove machines?** Recommendation: no. They cost money and move data. A thread may suggest one; only you press Create.
5. **May the phone command laptop threads through the server?** It would need a hub to send commands to a laptop, which is the path a compromised server would use. Recommendation: no. The phone sees laptop threads read-only.
6. **Version skew.** Recommendation: when the laptop updates, its cards offer "update cloud-1 too". Sync needs the same protocol major; otherwise the link is status-only until updated. Don't require exact versions as Zed does, because a box that's asleep shouldn't block the laptop.
7. **Which provider first?** Recommendation: exe.dev. It's the smallest package (its API is SSH), $15/mo covers several boxes, it isn't paused when idle, and it has keyless model access. The risks: a young company, backups in preview, and SSH that may end at exe.dev (FE checks). AWS second, for keeping everything in your own AWS account.
8. **Where the box gets its binary while the repo is private.** Recommendation: uploaded from the laptop after the laptop checks it. The box needs no GitHub access, and the same path works from a checkout. Once the repo is public, the box may fetch the release itself and check it against the laptop's hash.
9. **Backups.** Recommendation: a daily copy-down while the laptop is connected, keeping 7, plus one before every update and every remove. Provider snapshots and Litestream are extras.
10. **Remove on a box you brought yourself.** Recommendation: ask, with "keep a copy, then delete `~/.desk`" as the default. On boxes desk created, delete without asking, after the final backup.
11. **GitHub on the box.** A server thread may want to push. Recommendation: nothing by default; code moves by bundle. If you want pushes, use exe.dev's GitHub integration or a fine-grained token sent like a model key (FG), per machine.
12. **M4 before C1.** C1 needs `desk service install`. Recommendation: pull that one M4 commit forward rather than writing a second service installer here.
13. **Two laptops through one hub.** Relaying a laptop's events through a box would let a compromised box forge them, because events aren't signed. Recommendation: not in this spec. Each laptop pairs with the boxes directly and sees their threads, but not the other laptop's. If you later want both laptops' threads everywhere, each origin signs its events (Ed25519 over the envelope and a hash of the payload, with a redacted payload accepted only under a valid signed redaction), as its own package.
14. **Which threads a box holds.** Pairing copies every shared thread to the box, and the provider can read the box (decision 9). Recommendation: keep "shared by default, keep-on-this-machine per workspace", and make the pairing step show the count. If that's too much to put on a provider's disk, a per-machine "only threads that run here" filter is possible, but it needs a third origin scheme, so decide before C3.

## Sources

Read 2026-12-16 by the two research notes this spec is built from. Prices and limits change; re-read them before C2 starts and again before "Done".

- **exe.dev:** https://exe.dev/docs (full text at https://exe.dev/docs/all.md), https://exe.dev/pricing, https://exe.dev/docs/billing/personal, https://exe.dev/docs/proxy, https://exe.dev/docs/api, https://exe.dev/docs/https-tokens-for-vms, https://exe.dev/docs/vm-backups, https://exe.dev/docs/integrations-anthropic-wif, https://exe.dev/docs/integrations-tailscale-wif, https://exe.dev/docs/faq/how-exedev-works, https://blog.exe.dev/persistent. Not documented there, so checked in FE: whether SSH to a VM is end to end, and the proxy's behaviour with a loopback-only server.
- **AWS:** the public EC2 price map for US East (N. Virginia) Linux on demand, https://aws.amazon.com/vpc/pricing/ (public IPv4), https://aws.amazon.com/ebs/pricing/, https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-sessions-start.html, https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-prerequisites.html.
- **Fly.io, Hetzner, Codespaces, Fargate, Tailscale:** listed in the providers research note; used here only for the "later" and "no" rows.
- **Not verified anywhere:** Tailscale workload identity's GA status; exe.dev's workload-identity token path; Canonical's exact image parameter name. Each is in "Checked".

## Review log

**2026-12-16, adversarial review** (against CLAUDE.md, `docs/principles.md`, `docs/spec/m3.md`, `src/http/guard.ts`, `src/http/link.ts`, `src/store/redact.ts`, `src/node/identity.ts` and both research notes). Each finding and what changed:

1. **A compromised hub could erase the laptop's history.** "Any machine may write a redaction", and redaction rewrites stored events irreversibly, so a box could blank every laptop thread. Fixed: only a spoke may redact a hub's thread; a hub never writes to a laptop's thread (decisions 2, 3; FJ commit 2; a simulator test).
2. **A hub could forge other machines' events.** Events travelled "through whatever links exist" and carry no signature, so the fence trusted an `origin` field the relay could write. Fixed: a machine sends only its own events and accepts an origin only on that origin's link (decision 10, FI commit 1). Syncing two laptops through a hub is now open question 13.
3. **C1's tab collided with the laptop's session.** The cookie is `desk_session` with no port, and cookies ignore ports, so signing in to the box signed the laptop out and each desk received the other's token. Fixed: the cookie name carries the port, an owner-signed guard change in C1 (decision 1, FD, G130). Disclosed: the box's page runs same-site with the laptop's desk and can reach unguarded `localhost` services; after C4 the direct tab is off by default.
4. **exe.dev's proxy forwards ports 3000 to 9999 by itself,** which covered the planned ports 4151 and up. Fixed: machine ports start at 14151; the proxy's Host is now a C2 safety check, not only FN's.
5. **"Keyless" was treated as "safe".** exe.dev's gateway and workload identity, and EC2's metadata service, serve any process on the box, including a sandboxed command with network on (Linux shares the network namespace). Fixed: the network ask says so and offers no "Always"; the AWS role is limited to Claude on Bedrock; metadata v2 only (G151). Not fixed: blocking those addresses inside bwrap needs a network filter desk doesn't have.
6. **A long-lived SSH connection could lend the box your agent.** If your config forwards the agent, a compromised box could use it for as long as the link is up. Fixed: `ForwardAgent=no`, `ForwardX11=no`, refusal of configs that add remote forwards; the tunnel binds `127.0.0.1` explicitly with `ExitOnForwardFailure`.
7. **Values from the box and provider reached the browser and a shell unchecked.** `desk link` output was opened as given (a box could send your browser anywhere); the EC2 instance id goes into a `ProxyCommand`, which runs through a shell. Fixed: the laptop builds the sign-in URL from a checked code; ids, destinations and `uname -m` are checked.
8. **Redaction didn't reach backups.** The laptop keeps 7 daily copies of each box, M7 keeps before-release backups, and restoring one would bring a secret back. Fixed: desk rewrites every copy it made (the laptop's backups of a box only with your yes when the box wrote the redaction, so a hostile box can't wipe them); the WAL is truncated; titles, prompts and permission asks are blanked on delete; the outbox row goes once delivered; service logs carry no content (FJ, FC, G153).
9. **Order across origins wasn't total.** A mirror's redaction has its own origin, so `(epoch, originSeq)` couldn't place it. Fixed: foreign events take no place in the order; `event.redaction.applied` places their effect (FA commit 1).
10. **A move could strand a thread.** The release was appended before the files were sent, so a cut could leave a released thread with no files and no home. Fixed: files first, `thread.moving` and `thread.move_failed` events, a state and a way out for each cut (FO commit 2, G154). Takeover now records `upTo`, so "after the takeover" doesn't depend on clocks.
11. **A half-made box could be forgotten.** Fixed: `machine.creating` is written before the provider is called, AWS creates are idempotent by client token and tagged at creation, the card shows "create interrupted" (FB commit 1, FF commit 2, G150).
12. **"Teardown leaves nothing" wasn't true on exe.dev.** The $15 plan bills until cancelled, and desk can't cancel it. Fixed: said at remove and in "Done" (G152).
13. **The box service would stop at logout.** A user service without linger stops when the last SSH session closes, and bwrap may not run on a stock image. Fixed: linger and a real `bwrap` run are install steps and doctor checks; the root steps are named.
14. **Code could flow from a box to the laptop.** Fixed: only events and blobs travel that way, ingest fires nothing, blobs are checked against their hash, bundles are fetched with checkpoint git hardening, a brought-back branch is never checked out or set up automatically (decision 11, FI, FO).
15. **Provider privacy wasn't stated.** Pairing copies every shared thread to a disk the provider can read. Fixed: decision 9, a pairing prompt with the count, open question 14.
16. **Smaller fixes:** M7's `desk update` downloads with `gh`, which a box doesn't have, so the box update now uploads and switches with `--from` (FC commit 3); the 100 MB upload makes "about a minute" optimistic (G135); the AWS cost is broken down and excludes model use; "never paused" is now "not paused when idle", as the source says; FN never uses `tailscale funnel` or a public share, and the box's tailnet tag can't open connections to your devices; a restored backup always gets a new identity; Sources added.

Left open for the owner: open questions 13 (two laptops) and 14 (which threads a box holds), and the network filter in finding 5.

## Referrals (research, owner to decide)

You asked whether desk could earn commissions when it helps someone set up a server. Short answer: a little, mostly as account credit, not cash. Read 2026-12-16 from each program's own pages. Amounts change; re-read before building.

| Provider | Program? | Referrer gets | New user gets | Window and conditions | Self-referral, embedding, disclosure |
|---|---|---|---|---|---|
| exe.dev | Yes, "invite rewards" | Credits, extra memory or extra disk, whichever you pick; amounts not published | The same reward, plus the 7-day trial | Granted only after the new user upgrades to paid; no expiry stated | Docs and terms silent on all three; terms let exe.dev judge promo eligibility by device, payment method and email |
| DigitalOcean | Yes | $25 credit, no cap; never cash | Standard signup credit | After they pay for $25 of usage; no window stated; teams in an organization excluded | Referral docs silent; promo terms void credits on accounts "created solely" to get them |
| Akamai (Linode) | Yes | $25 non-expiring credit | $100 for 60 days, card required | After 90 days active and $25 spent; you must spend $25 first to get a link | Silent on self-referral and disclosure; links may go "on your website and social media" |
| Vultr | Yes, cash payouts | Not confirmed: vultr.com refused automated reads, and third-party figures disagree ($25 to $100) | Not confirmed | User active 30+ days; paid on the 1st and 15th | Not read |
| Hetzner | No | Programme discontinued (Hetzner FAQ); old links earn nothing | | | |
| Fly.io | No | "We do not" (staff, March 2024) | | | |
| Render | No public programme found | | | | |
| Railway | Yes, cash or credit | 15% of invoices for 12 months, cash via Stripe ($100 minimum); template authors 25% of deploys | $20 credit | Only signups through the link | Silent on self-referral, embedding and disclosure |
| AWS | No, confirmed | Partner terms 8.9: no "revenue sharing, commission fees, or similar arrangement". Amazon Associates covers no services except Home Services, and bans its links in "any client-side software". Marketplace charges sellers 1.5% to 3%, it pays nothing | | | |
| Tailscale | No commission | Insiders get a discount code to share; reselling and referral partnerships are for businesses | A discount | | Insider Code of Conduct, not public |
| Anthropic API | No | Nothing for API sign-ups. Claude subscriptions have a referral credit: usage credit only, no cash, earned when the referred person pays; they can't be a current or past subscriber. The Claude Partner Network gives approved firms referral credit | | | |

What this means:
- **Credit goes to whoever owns the link,** so a link built into desk pays the desk project's account, not the person setting up. Only Railway and Vultr pay cash, and desk plans neither.
- **Syncing your own second machine earns nothing.** A referral counts only when someone else opens a new account through the link.
- **No programme says whether software may carry a link by default.** Silence isn't permission: ask exe.dev, DigitalOcean and Akamai in writing first.
- **Disclosure is the law anyway.** The FTC's Endorsement Guides need a clear note next to the link; "paid link" is enough, a note behind "more" is not.

Recommendation, to keep desk honest:
1. **A package, `referrals`, off with one switch.** The owner of a desk install can turn it off or put in their own code, in settings like any package. It sends nothing home: the provider tracks the sign-up, not desk.
2. **Shown where you press Create, never hidden.** One line by the link: "This sign-up link gives you <reward> and gives the desk project <reward>. [Turn off]". The plain sign-up link sits beside it.
3. **It never changes which provider desk recommends.** The provider-choice code takes no referral input, a test checks that the ranking is the same with the package on and off, and providers with no programme (AWS, Hetzner, Fly.io) are offered exactly as before.
4. **The model never sees the link.** Only the owner presses Create (open question 4), so the link lives in that screen and never in a prompt or a tool result.
5. **Start with exe.dev only,** because it's the first provider and both sides get the reward. Add DigitalOcean and Akamai only after they agree in writing. Expect credits that pay part of desk's own hosting, not income.

Sources: https://exe.dev/docs/invites, https://exe.dev/docs/terms-of-service, https://docs.digitalocean.com/platform/teams/how-to/refer-others/, https://www.digitalocean.com/referral-program, https://www.digitalocean.com/legal/promotional-credit-terms, https://techdocs.akamai.com/cloud-computing/docs/referral-program, https://www.vultr.com/company/referral-program/ (search summary only), https://docs.hetzner.com/cloud/general/faq/, https://community.fly.io/t/fly-io-affiliate-program/18859, https://railway.com/affiliate-program, https://docs.railway.com/community/affiliate-program, https://blog.railway.com/p/open-source-partner-program, https://aws.amazon.com/partners/terms-and-conditions/, https://affiliate-program.amazon.com/help/operating/policies, https://docs.aws.amazon.com/marketplace/latest/userguide/listing-fees.html, https://tailscale.com/insiders-program, https://assets.claude.com/8d3039873a8e1adae8b98e487f696b3a524c437b.pdf (Claude Promotional Credit Offer Terms, effective 2026-05-19), https://www.anthropic.com/news/services-track-partner-hub, https://www.ftc.gov/business-guidance/resources/ftcs-endorsement-guides-what-people-are-asking.

## Incremental plan (owner, 2026-12-16)

The owner: "let's work on this incrementally, so at the very least, a person can sync another machine to our local desk and have those in sync. maybe we can get some commissions on that. so there would be a global event log? and if it's not set up over there, we can use desk to help them set it up as well. and then we can work on the exe.dev integration or aws integration."

The owner approved C0's core change: threads are ordered by a clock every machine shares instead of the local cursor, with a machine identity and an origin on every event. M4's `desk service install` is pulled forward.

This section replaces the Milestones order and "Build order" above for C0 to C4. Each package's detail above still stands except where this section changes it. Commissions are covered by "Referrals" above: syncing your own second machine earns nothing, and exe.dev's invite credit is the first candidate, in Increment 4.

### Is there a global event log?

**No single log that every machine writes into, and no server in the middle.** Each desk keeps its own log. Every event has said since M1 which machine wrote it (`origin`) and its number there (`originSeq`). Sync copies each machine's own events to the machines it's paired with. After a sync, every paired machine holds the same events for every shared thread: one history, kept in several copies.

- **Nothing to merge.** Each thread is written by one machine at a time, its home. Another machine holds a read-only copy and, from Increment 5, sends its commands to the home.
- **The same order everywhere.** The thread clock (FA1) makes every copy put a thread's events in the same order, so every copy would build the same request.
- **Not everything travels.** Threads kept on one machine (FA3) never leave it.
- **Two laptops** each pair with the servers directly. Each sees the servers' threads but not the other laptop's (open question 13).

### The increments

| # | You get | Packages | Needs | Guard-rail files edited |
|---|---|---|---|---|
| 1 | Nothing you can see. The log is ready for a second machine. | FA1, FA2 | nothing | `src/serve.ts` (FA2, two lines) |
| 2 | desk installs itself on another machine you reach over SSH, keeps it running, and opens it in a tab through a tunnel. Each step shows its command and waits for your yes. | FT, FB, FC, FV, FD, FU; SH from signin.md | 1 | `test/sandbox/audit.test.ts`, `src/sandbox/index.ts`, `src/main.ts`, `src/config.ts`, `src/serve.ts`, `src/http/link.ts`; `src/http/guard.ts` only through SH (N9 is merged) |
| 3 | Sync. Each machine shows the other's threads, read-only, with a badge, and they read offline. | FA3, FH, FI, FJ commit 1, FK | 1, 2 | `src/http/link.ts`, `src/main.ts`, `src/serve.ts`, `test/sandbox/audit.test.ts` |
| 4 | One command on exe.dev, then AWS. | FE, FF, FG | 2 | `test/sandbox/audit.test.ts`; FG is an auth change, so its route needs the owner's yes |
| 5 | Run a thread on the other machine from this laptop's tab. | FL, FM, FJ commits 2 and 3; FN optional | 3 | none; FN edits `src/http/guard.ts` |

- **Why 4 comes before 5.** The owner put exe.dev and AWS straight after sync. Neither needs the other: Increment 4 needs only Increment 2, and Increment 5 needs Increment 3. C5 (moves) and C6 (extras) follow unchanged.
- **Guard-rail files** are those in tonight.md's rule. A package that edits one is built on an `owner/` branch, like O1 to O3, and merges only with the owner's yes.

### Increment 1: the log ready for a second machine

Two commits. The owner sees no change, and every existing log keeps working as it is.

#### FA1: threads ordered by their clock (1 commit, core)

- **The order key is `(epoch, at, origin, originSeq)`.**
  - `epoch` comes first, so after a hand-off (C5) the new home's events follow the old home's whatever the two clocks say.
  - `at` is the hybrid logical clock (`src/node/clock.ts`) that every event has carried since M1.
  - `origin`, then `originSeq`, break a tie. Only two clocks writing at once can make one, and every copy breaks it the same way.
- **Why not `(epoch, originSeq)`, as FA commit 1 above says.** `originSeq` counts per machine, so it orders one machine's events only. One machine can hold two origins in one thread and one epoch: FA2 gives a copied database a new id, and M7's Restore does the same. Old origin's #500 would sort after new origin's #1. The clock keeps them in order, because it starts from the newest stamp stored, whoever wrote it.
- **What changes:**
  - New `src/loop/order.ts`, pure with no Bun APIs, so Increment 3's read-only view can use it in the browser:
    - `compareEvents(a, b)` by the key;
    - `isBefore(a, b)`;
    - `threadOrder(events)`: one pass that returns the same array when it's already in order, which it always is on the home, and a sorted copy otherwise. The request path gains one linear pass, not a sort.
  - `src/loop/request.ts`:
    - `conversationOrder`, `threadSettings` and `buildRequest` take `threadOrder(events)` first;
    - the cursor comparisons become `isBefore`: stale thinking (line 120), effort changes (184, fed by 195) and notes (198);
    - effort changes and notes are picked from the ordered array.
  - `src/loop/reply.ts:343`: `last.cursor > started.cursor` becomes `isBefore(started, last)`.
- **What keeps `cursor`.** It stays this machine's arrival number, for things that never reach the model:
  - the live replay (`live.ts`) and `/api/log?after`;
  - the thread cache's freshness check (`thread-cache.ts`);
  - `rebuildProjections`;
  - claims across threads (`claim-state.ts:27`), since claims never leave a machine.
- **What doesn't change:** `appendEvent`, `src/types.ts`, the schema, the thread cache, and asks, claims and peers. Those run only on a thread's home, where arrival order is thread order. Received events fire nothing (decision 11).
- **How existing logs migrate: nothing is rewritten and there is no migration.** Every event since M1 already carries `origin`, `originSeq`, `epoch: 0` and `at`. On one machine the clock order equals the arrival order:
  - `serve.ts:39` makes one clock per process, started after the newest stored stamp, so a restart or a clock set back still ticks later;
  - every `appendEvent` ticks it inside its IMMEDIATE transaction, so commit order is tick order;
  - the counter breaks ties within a millisecond.
  - **The one exception** is two desks on one `DESK_HOME`, each with its own clock, which O3 stops. Checked 2026-12-16 on copies of the owner's logs: `~/.desk` is empty; `~/.desk-dev` has 160 events in 3 threads from one origin, with none out of order. Before merging, the builder runs the same check on fresh copies (a throwaway script, not committed) and puts the counts in the commit body. If any thread is out of order, stop and report.
- **How request N stays a prefix of N+1 on one machine.** With one epoch and the clock in arrival order, `threadOrder` returns its input unchanged, and each `isBefore` gives the answer the cursor comparison it replaces gave. So every request is byte-for-byte what today's builder makes, and today's prefix tests carry over unchanged.
- **Tests:**
  - **order:** epoch beats the clock; the clock beats origin; a tie goes by origin, then sequence; `threadOrder` returns the same array object when it's already in order.
  - **Shuffled arrival:** for the cases in `request.test.ts`, build once in log order and once from a shuffled copy, and get identical JSON. The cases are a thinking drop after a redaction, a note, a queued message, a steer and an effort change.
  - **New identity:** a thread written by `node-a`, then by `node-b` from sequence 1 in the same epoch, builds the same request as the same thread written by `node-a` alone.
  - **Prefix:** after each exchange, request N's messages are a prefix of N+1's.
  - The existing request, notes, redaction and reply tests pass unchanged.
- **Size (estimate):** about 40 lines of code and 120 of tests.

#### FA2: the machine key, and a copied database gets a new identity (1 commit)

- **The key.** New `src/node/key.ts`, `adoptMachineKey(db, home)`. At first start it makes an Ed25519 key pair with WebCrypto. Checked: Bun 1.4.5 makes one, exports a 32-byte raw public key and a PKCS#8 private key, and signs and verifies.
  - The private key goes in `<home>/node/key`, the folder 0700 and the file 0600, written to a temporary name and then renamed.
  - The public key is recorded in `desk.db`, in a one-row table `node_key` that `key.ts` creates as `identity.ts` creates `node`.
  - `<home>` is `DESK_HOME`, already hidden from sandboxed commands. `desk.db.backup` and M7's backups copy the database, never the key.
- **Every start:**

  | `desk.db` records a key | Key file | What desk does |
  |---|---|---|
  | no | no | First start after FA2, or a fresh install: make the key, record it, keep the node id |
  | no | yes | A database from before FA2 beside a key: record the file's key, keep the id |
  | yes | same key | Normal start |
  | yes | missing | A copied database: a new node id and a new key |
  | yes | a different key | A copied database on a machine with its own desk: a new node id, and record the file's key |
  | | can't be read | Refuse to start: "the machine key at <path> can't be read; move it aside to give this desk a new identity" |

- **A new identity** replaces the id in the `node` table, which isn't the log. Events already written keep their origin; the next one is the new origin's #1, and FA1 sorts it after them. desk prints "this database was copied from another machine; this desk now writes as <id>".
- **Wiring:** `src/serve.ts` calls `await adoptMachineKey(db, config.home)` just before `nodeId(db)` (line 38), and prints the line above when the identity is new. These two lines are Increment 1's only guard-rail edit. `nodeId` keeps its signature, because the isolation bench loads it from older commits.
- **Not done here:** signing anything. Increment 3's handshake is the first use. FA2 lands now because Increment 2 is the first time a database can reach a second machine. Two machines writing under one id would make two different events with the same `(origin, originSeq)`, which sync could never untangle.
- **The limit:** a database copied before FA2 lands can't be told apart, since it records no key. FI's copy check catches it at the first sync (Increment 3).
- **Tests:**
  - a fresh start writes the key once, 0600, and the id survives reopening;
  - a database from before FA2 keeps its id and gains the record;
  - `desk.db` copied without the key file gets a new id, its old events keep their origin, and the next append is the new origin's #1;
  - a database copied next to a different key gets a new id;
  - an unreadable key file refuses with the text above;
  - the key file's bytes appear nowhere in `desk.db`.
- **Size (estimate):** about 60 lines of code and 90 of tests, plus 2 in `serve.ts`.

#### When Increment 1 is built

- **FA1** owns new `src/loop/order.ts`, `src/loop/request.ts`, `src/loop/reply.ts` (line 343 only), new `test/loop/order.test.ts` and `test/loop/request.test.ts`.
  - CB·CD owns `reply.ts` in wave 3, which is being built now. So FA1 goes first in wave 4, where none of its files has another owner.
  - workspace-change.md's WA (wave 6b) builds on FA1. Its owner note uses the note rule FA1 rewrites, and its prefix tests run on top unchanged.
- **FA2** owns new `src/node/key.ts`, `src/serve.ts`, and new `test/node/key.test.ts`.
  - No package owns these in any wave, so it can start now, on `owner/fa2-machine-key`.
  - O3's branch also edits `serve.ts`; whichever merges second rebases.
- **Golden path G155:** copy `~/.desk/desk.db` (without `node/`) into a new `DESK_HOME` and start desk there. It prints that it took a new identity, an old thread replies, and the new events carry the new origin.
- (`docs/spec/branches.md` exists now: see FP.) Forks (M6) make a new thread whose `parent` points into another, and FA1 orders events within one thread only, so forks aren't affected.

### Increment 2: desk on your other machine, through a tunnel

The owner (2026-12-16): "i think most people who want remote would just set it up on their remote, and just have it run local there, and have a tunnel from their desktop over there. we should find a way to help them set that up." And: "as long as we are secure, and we can't suffer from man in the middle attacks, i am good."

So this increment is exactly that shape. desk runs on the other machine as an ordinary desk on that machine's own `127.0.0.1`, kept running as a user service. This laptop reaches it through an SSH tunnel, and the browser signs in to it with a one-time link. There is no sync yet. Linux boxes come first; a Mac with Remote Login is FT commit 3's target.

#### The command is `desk remote`

`desk cloud` is renamed `desk remote` everywhere in this spec. Why:
- It's the owner's word, and most of these machines aren't a cloud: a Mac mini at home, a desktop at work, a Hetzner box.
- `git remote add` is a shape people already know.
- Adopting a machine you have and making a new one are different acts, and only one of them bills. So they get different verbs: `desk remote add [user@]host` adopts; `desk remote create exe.dev|aws` (Increment 4) makes one and shows the cost first. A host that happens to be called `aws` can't be mistaken for the provider.
- Settings keeps the section name "Machines".

In this increment: `desk remote add <[user@]host> [--name N]`, `ls`, `open <name>`, `update <name>`, `remove <name>`. Later: `create` (FE, FF), `key` (FG), `pair` and `unpair` (FH), `rekey` (FP).

#### Three ways in

1. **"Set it up for me."** `desk remote add alice@box`, or Settings → Machines → Add. desk on this laptop, one step at a time:
   1. checks your SSH config for the box, asks you about the box's host key, and checks your key logs in;
   2. reads the box (`uname -sm`, `id -un`) and looks for a desk already there;
   3. checks the two things that need root (bubblewrap, linger) and, if either is missing, shows you the line to run yourself;
   4. finds the desk binary for the box at this laptop's version, uploads it, and checks its SHA-256 on the box;
   5. runs `desk service install --port <port>` there, with a port free on both ends, from 14151 up;
   6. runs `desk doctor --json` there;
   7. opens the tunnel, `-L 127.0.0.1:<port>:127.0.0.1:<port>`;
   8. runs `desk link` there, keeps only the code, and gives you "Open box", which signs this browser in to the box's desk in a new tab.
2. **"I already run desk there."** The same command. Step 2 finds `desk --version` and `desk service status --json`, so desk skips the upload and install and goes to the tunnel and sign-in.
   - If the box's desk isn't a service, or uses a port this laptop needs (4141 on both is the usual clash), one step offers `desk service install --port <free port>` there. Skip keeps yours as it is; the tunnel then works whenever it runs, on a port free here.
   - An older desk there is fine: there's no sync to disagree about yet. The card shows both versions.
3. **No desk on this laptop.** On the box, `desk service install` ends by printing this when it was run over SSH (`SSH_CONNECTION` is set), and `desk link --tunnel` prints it at any time:

   ```
   desk here listens on 127.0.0.1:14151 only. To open it from your laptop:
   1. On your laptop, run this and leave it open (use the name you ssh to):
        ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:14151:127.0.0.1:14151 alice@box
   2. The first time, ssh shows this machine's key. It must be one of:
        ED25519  SHA256:...
        ECDSA    SHA256:...
      If ssh shows anything else, answer no: something may be in the middle.
   3. Then open this in your laptop's browser. It works once, within 10 minutes:
        http://127.0.0.1:14151/setup?code=...
   If your laptop runs desk, `desk remote add alice@box` does all of this for you.
   ```

   - The fingerprints are read from `/etc/ssh/ssh_host_*_key.pub` and computed in desk (the SHA-256 of the key blob, unpadded base64, as `ssh-keygen -l` prints it), so this spawns nothing.
   - `alice` is the box's user and `box` is its `hostname`, with "use the name you ssh to", since only you know what your laptop calls it.
   - It never suggests turning host-key checking off.

#### Every step shows its command and waits for you

- **The steps are data.** FC's `setupPlan` returns a fixed list, each `{id, title, why, kind, commands}`. The model never writes one (decision 7). The kinds:
  - `run`: desk runs it after your click. Buttons: Run, Skip, Stop.
  - `trust`: the host-key question (below). Buttons: Trust this key, Stop.
  - `you-run`: a root step on a machine you brought, such as `ssh -t alice@box sudo loginctl enable-linger alice`. desk shows the exact line for your own terminal and never runs it. "I ran it" runs the check again.
  - `open`: the sign-in link.
- **What you see.** Add lists every step first. Then each step is a card with its title, why it's needed, and its exact commands as plain text, such as `ssh alice@box uname -sm`; "desk's ssh options" expands to the full argv. Output streams in as text. In a terminal, `desk remote add` prints the same and asks y/n.
- **The guard rail.** Each step waits for your click. "Run the remaining steps without asking" is the owner's switch: only your click turns it on, a badge shows while it's on, and it ends with that setup. It never answers a `trust` or `you-run` step.
- **The record.** Each finished step appends `machine.step {machine, step, exitCode, ms}` to the system thread `desk`. Output is kept in memory only (the last 200 lines) and never stored.
- **Ask desk about a failed step** (FU). A failed card has "Ask desk about this". It opens a new thread with a draft holding the step's title, commands and last 50 lines of output. You read it and press Send. The model can explain; it has no machine tools and can't run a step.

The steps of an add, in order. A step that finds nothing to do says so and passes.

| Step | Kind | Commands (shown without desk's ssh options) | Notes |
|---|---|---|---|
| config | run | `ssh -G alice@box` (local) | refuses forwards and `KnownHostsCommand` in your config (below) |
| host-key | trust | a probe that logs in with nothing | the first-connect question |
| login | run | `ssh alice@box true` | on failure: run `ssh-copy-id alice@box` and `ssh-add` yourself |
| read | run | `uname -sm`, `id -un`, `.local/bin/desk --version`, else `desk --version`, then `<desk> service status --json` | each answer checked before use |
| sandbox | run, then you-run | `bwrap --version` (Linux) | missing: `ssh -t alice@box sudo apt-get install -y bubblewrap` on Ubuntu or Debian, else "install bubblewrap with your package manager" |
| linger | run, then you-run | `loginctl show-user alice --property=Linger` (Linux) | off: `ssh -t alice@box sudo loginctl enable-linger alice` |
| release | run, then you-run | (local) find and hash the binary | missing: the line to build or fetch it (FC) |
| upload | run | `mkdir -p .local/bin`, `dd of=.local/bin/.desk-upload-<16 hex> bs=1048576` with the binary on stdin | |
| check | run | `sha256sum .local/bin/.desk-upload-<hex>` (`shasum -a 256` on macOS), then `chmod 755` and `mv -f` to `.local/bin/desk` | a mismatch runs `rm -f` on the upload and stops: "checksum mismatch, nothing installed" |
| service | run | `.local/bin/desk service install --port 14151` | port taken there (exit 3): the next free port, shown again, waits again. A desk run by hand there (exit 5): stop it first, then Run again |
| doctor | run | `.local/bin/desk doctor --json` | ready when every check but `model` is ok |
| tunnel | run | (local) `ssh -L 127.0.0.1:14151:127.0.0.1:14151 alice@box cat` | see FD |
| open | open | `ssh alice@box .local/bin/desk link` | only the code is kept |

An adopted desk skips release, upload, check and service, unless the port or service step above applies. `update` is release, upload, check, service and doctor. `remove` stops the tunnel, runs `desk service uninstall`, offers `rm -f .local/bin/desk` and, separately, `rm -rf .desk` (default Skip: there's no backup to copy down until M7's `desk backup`, so the card says the box's threads would be gone for good), then lists leftovers: a service still installed, a binary still there, a tunnel, a `known_hosts` line.

#### No man in the middle

- **desk keeps its own `known_hosts`** at `~/.desk/machines/known_hosts`, 0600 in a 0700 folder. It's written from the `machine.trusted` and `machine.removed` events, so the log stays the truth and remove clears it.
- **Each machine's key is pinned by alias.** Every ssh desk runs passes `-o HostKeyAlias=desk-<machine id>`. The pin follows the machine record, not a DNS name or an IP, so a name that later points somewhere else can't inherit the trust.
- **The first connect asks you.**
  1. A probe captures the key the box offers without logging in. Every way to log in is off (`PubkeyAuthentication=no`, `PasswordAuthentication=no`, `KbdInteractiveAuthentication=no`, `GSSAPIAuthentication=no`, `HostbasedAuthentication=no`), and `StrictHostKeyChecking=accept-new` points at a throwaway file that desk reads and deletes. That file trusts nothing, and the box is offered no credential.
  2. The card shows the key's type and SHA-256 fingerprint, and what your own `~/.ssh/known_hosts` says about this host (looked up with `ssh-keygen -F`): "matches the key your own ssh already trusts", "differs from the key your own ssh trusts: stop unless you know why", or "your own ssh hasn't seen this host".
  3. It says how to check the key on the box, through a way in you already trust (its console, or a session you know is direct): `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`, for the type shown.
  4. "Trust this key" appends `machine.trusted {machine, keyLine, fingerprint}` with the exact line the probe captured, never a second probe. The answer must name the fingerprint it was shown, so a page left open can't trust a key that appeared since.
- **After that, a changed key stops everything.** Every ssh runs with `StrictHostKeyChecking=yes`, `UserKnownHostsFile=<desk's file>`, `GlobalKnownHostsFile=/dev/null`, `UpdateHostKeys=no`, `VerifyHostKeyDNS=no` and `CheckHostIP=no`. When ssh reports a changed key, desk stops that machine's steps and its tunnel, with no retries, and says:
  > box answered with a different host key than the one you trusted on 16 Dec (was SHA256:…, now SHA256:…). desk won't connect. If you rebuilt or reinstalled box, check its new key on the box, then press "Check the new key". Otherwise someone may be in the middle.

  "Check the new key" asks the first-connect question again, showing both fingerprints.
- **No switch turns checking off.** That's the owner's condition. The one way past a changed key is the owner pressing Trust after seeing both fingerprints, which is the owner's call (principle 6).
- **Nothing reuses a connection desk didn't check.** Every ssh passes `ControlMaster=no` and `ControlPath=none`, so a shared connection your config opened, checked against your own `known_hosts`, never carries desk's commands.
- **Your SSH config stays yours, minus the risky parts.** desk uses your `~/.ssh/config` for aliases, `ProxyJump` and keys. Before first use it reads `ssh -G <dest>` and refuses a destination whose config adds `LocalForward`, `RemoteForward`, `DynamicForward` or `KnownHostsCommand`. Every ssh also passes `ForwardAgent=no`, `ForwardX11=no`, `ForwardX11Trusted=no`, `Tunnel=no`, `PermitLocalCommand=no` and, except the tunnel, `ClearAllForwardings=yes`. Options on the command line win over your config.
- **Boxes desk creates (Increment 4)** also fetch the fingerprint by a separate route where the provider has one, as placement.md's owner decision says.

#### No command injection

- **The destination** must be `[user@]host`: user `[A-Za-z0-9_][A-Za-z0-9._-]{0,31}`, host `[A-Za-z0-9][A-Za-z0-9.-]{0,252}`. desk passes `--` before it.
  - So it can't start with `-` (option injection), and can't carry `%`, spaces, quotes or `:`.
  - That also keeps it safe inside a `ProxyCommand` from your own config, which ssh runs through a shell with the host put in for `%h`.
  - A port or an IPv6 address goes in a `Host` block in `~/.ssh/config`, and the error says so.
- **Remote commands are words from a fixed set of characters.** ssh joins a remote command into one string that the box's shell parses. So desk's runner refuses, before ssh starts, any word with a character outside `[A-Za-z0-9._/:=@+,-]`: never a space, quote, `$`, backtick, `;`, `|`, `&`, `<`, `>`, `*`, `?`, `~` or newline. The box's shell, whichever it is, then sees exactly the words desk meant.
  - Paths are relative to the home folder, where OpenSSH starts a command: `.local/bin/desk`, never `~`.
  - The upload is `dd of=<file>` with the binary on stdin, so it needs no redirection.
- **Every value from the box is checked, and never put into a later command unchecked.** `uname -sm` must be `Linux` or `Darwin` with `x86_64`, `aarch64` or `arm64`; `id -un` a user name of the destination's form; `desk --version` `desk <semver>`; a hash 64 hex characters; `service status --json` and `doctor --json` fixed shapes; `desk link` exactly `http://127.0.0.1:<the machine's port>/setup?code=<64 hex>`.
- **Spawned with argv, never a shell,** by absolute path (`/usr/bin/ssh`, `/usr/bin/ssh-keygen`), from one file, `src/machines/ssh.ts`.
- **On the box, paths that go into service files are checked too.** `desk service install` refuses a binary or workspace path with a character outside `[A-Za-z0-9._/+-]`, because systemd expands `%` and `$` in a unit, and launchd reads a plist as XML.
- **Output is cleaned text.** Each stream is capped at 1 MB. Control characters other than newline and tab are removed before output reaches your terminal or the page, so a box can't retitle your terminal, move its cursor or write your clipboard (OSC 52). The page renders it as text, never HTML.

#### No leaked credentials

- **desk never sees a password or a private key.** Every ssh runs with `BatchMode=yes`. It uses your agent and key files the way your own ssh does, and never prompts. If login fails, the card shows `ssh-copy-id alice@box` and `ssh-add` for you to run.
- **ssh gets a small environment:** `HOME`, `USER`, `LOGNAME`, `PATH` and `SSH_AUTH_SOCK`. A `SendEnv` in your config can't send `ANTHROPIC_API_KEY`, or anything else desk was started with.
- **No model key goes to the box in this increment.** The box's desk starts with no model, and you connect one in its own Settings, through the tunnel. desk sending a key is FG (Increment 4).
- **The sign-in code.** The laptop keeps only the 64-hex code from `desk link` and builds the URL itself, so a box can't send your browser elsewhere. The code is never in an event or a log. The page gets it once, as the "Open box" link. In a terminal it's printed, and never put in a process's arguments, which other users can read on macOS too (`/bin/ps` is setuid root; audit A1-4): on macOS VA's `openInBrowser` hands it to `osascript` on stdin, and on Linux it's only printed, because `xdg-open` takes the link as an argument (signin.md question 10, answered).
- **The service on the box** runs from a unit with fixed text: the binary, `--port`, `DESK_NO_OPEN=1`, `DESK_SERVICE=1` and a fixed `PATH`. Nothing from the installing shell's environment is written into it. In service mode desk doesn't print the setup link at start, so journald and launchd's log never hold a live code. That was FT's owner question; its recommended answer is taken, and it's one line to undo.
- **The laptop's cookie, until SH lands.** The tab at `127.0.0.1:<port>` gets its own `desk_session_<port>` (N9, merged). But cookies ignore ports, so the browser also sends this laptop's `desk_session_4141` to the box's desk. The box can't use it: the laptop's desk accepts it only with its own Host and Origin, which neither the box nor its page can send. SH (signin.md, a second token per origin) makes the cookie useless on its own. It should land before this increment is called done, and until then the Open card says the box receives the cookie.

#### Packages

Every commit is at most 150 lines of code and 150 of tests. Tests never ssh to a real host: they run against a fake `ssh` (FB's `test/machines/fake-ssh.ts`, a script that records its argv, environment and stdin, and answers from a scenario file), or against an injected runner. A manual check may use `ssh localhost` only if `ssh -o BatchMode=yes localhost true` already works without a password; otherwise skip it.

- **FT: `desk service`, M4's, pulled forward (5 commits, `owner/ft-service`).**
  1. **The spawn allow-list for the increment** (lands first, alone): `test/sandbox/audit.test.ts` allows `src/service/` (systemctl, loginctl, launchctl), `src/machines/ssh.ts` (ssh, ssh-keygen), and exactly the browser-open line in `src/cli/remote.ts`.
  2. **Linux.** `desk service install [--port N] [--workspace P]`, `uninstall`, `status [--json]`.
     - The unit is `desk.service` in `$XDG_CONFIG_HOME/systemd/user/` (default `~/.config`): `ExecStart=<process.execPath> --port N`, `Restart=on-failure`, and the fixed environment above.
     - It refuses from a checkout ("install the desk binary first"), and refuses a path outside the character set above.
     - It checks the port is free on 127.0.0.1 before writing anything (exit 3). With linger off it prints `sudo loginctl enable-linger <user>` and exits 4, before writing anything.
     - A desk started by hand that already answers on `~/.desk/link.sock`, while the service isn't running, makes it exit 5 before writing anything: only one desk runs on a data folder, so the service would restart forever beside it. It says to stop that desk first.
     - Over SSH, the tunnel text it prints uses only a link for the port it installed.
     - Then `systemctl --user daemon-reload` and `enable --now`. Installing again rewrites the unit and restarts it.
     - `status --json` prints `{installed, running, port, version, linger}`.
  3. **macOS.** `~/Library/LaunchAgents/dev.desk.plist` with `KeepAlive`, loaded with `launchctl bootstrap` (which domain works over SSH with nobody at the screen is in Checked).
  4. **doctor and service mode.** A service check: not installed is fine; installed must be running, with linger on Linux. `desk doctor --json` prints the checks as `[{name, ok, detail, fix?}]`. `config.ts` gains `service` from `DESK_SERVICE=1`, and `serve.ts` skips printing the link when it's set.
  5. **The third way in.** `desk link --tunnel`, and the same text after `service install`; `src/service/host-keys.ts` reads and fingerprints the host keys. Then `GUARD_RAILS` in `src/sandbox/index.ts` gains `src/service`, `src/machines/ssh.ts` and `src/machines/known-hosts.ts`, after the secrets wave's ENV merges, because ENV builds in `src/sandbox/`.
- **FB: machines core (3 commits),** replacing FB above for this increment.
  1. **The destination and the record.** `src/machines/dest.ts`: `parseDest` and `machineName`. `src/machines/records.ts`: `machine.added {id, name, dest, port}`, `machine.trusted {id, keyLine, fingerprint}`, `machine.read {id, os, arch, user, init}`, `machine.step {id, step, exitCode, ms}`, `machine.ready {id, port, version}` and `machine.removed {id}`, appended to the system thread `desk` with `appendEvent` and folded by `listMachines(db)`, which reads every machine type but `machine.step`. No new table and no migration. `machine.creating` and the provider list wait for Increment 4, when desk first makes boxes and has a second provider (no abstraction used once).
  2. **The runner.** `src/machines/ssh.ts`: the fixed option list, `runRemote(machine, words, {stdinFile?, timeoutMs?})` returning `{exitCode, stdout, stderr, hostKeyChanged, timedOut}`, the word check, the small environment, the 1 MB cap, `cleanOutput`, and a timeout that sends TERM, then KILL after 2 s. The path of `ssh` is a parameter, so tests point it at the fake.
  3. **Host keys.** `src/machines/known-hosts.ts`: `checkConfig` (`ssh -G`), `probeHostKey`, the lookup in your own `known_hosts`, `fingerprint(keyLine)`, and `writeKnownHosts(home, machines)`, which rewrites desk's file from the fold (temporary name, then rename). Its spawns go through `ssh.ts`.
- **FC: the setup plan (4 commits),** replacing FC above for this increment. It is built against an injected runner with the same shape as FB's `runRemote`, so it needs nothing of FB's to build.
  1. **The release.** `src/machines/release.ts`: `findRelease({version, os, arch})`. In order: this laptop's own binary when it's compiled for the same OS and CPU; `~/.desk/releases/<version>/desk-<version>-<target>` beside a `SHASUMS256.txt` whose line for that exact name matches; a checkout's `dist/` the same way. Otherwise the `you-run` line: `bun run build <target>` in the checkout, or "put desk-<version>-<target> and SHASUMS256.txt from the v<version> release into ~/.desk/releases/<version>/". The hash the laptop checked is the trust root.
  2. **The plan.** `src/machines/plan.ts`: `setupPlan(kind, facts)` for `add`, `update` and `remove`, as in the table. It's pure, and is worked out again as facts arrive (after `read`, a desk already there drops the install steps).
  3. **The setup.** `src/machines/setup.ts`: one setup's state, its answers (`run`, `skip`, `stop`, `trust`, `ran`, `auto`), running a step through the injected runner, turning checked answers into facts, appending `machine.step`, and the 200-line output tail. `auto` never answers `trust` or `you-run`.
  4. **Update and remove,** with the leftovers check. Backup waits for M7's `desk backup`.
- **FV: Settings → Machines (3 commits).** New `src/web/packages/machines/`, built against this contract with a fake `fetch` in its tests, and registered by FD.
  - `GET /api/machines` gives `{machines: [{id, name, dest, port, state, version?, laptopVersion}]}`, where state is `setting-up`, `ready`, `connecting`, `offline`, `host-key-changed`, `port-taken` or `failed`.
  - `POST /api/machines {dest, name?}` gives `{id}`.
  - `GET /api/machines/:id/setup` gives `{kind, auto, current, done, steps: [{id, title, why, kind, commands, state, exitCode?, fingerprint?: {type, sha256, yours}, previous?: {sha256, trustedAt}, url?}], output}`.
  - `POST /api/machines/:id/answer {step, answer, fingerprint?}` gives the same setup view.
  - `POST /api/machines/:id/open` gives `{url}`; `POST /api/machines/:id/remove` starts a remove.
  - The page polls the setup every 500 ms while one runs. It renders everything as text. It opens a sign-in URL only if it matches `^http://127\.0\.0\.1:\d+/setup\?code=[0-9a-f]{64}$`, as a link with `rel="noopener noreferrer"`.
- **FD: the wiring (5 commits, `owner/fd-remote`),** after FT, FB, FC and FV merge.
  1. **The tunnel.** `src/machines/tunnel.ts`: `ssh -T -o ExitOnForwardFailure=yes -o GatewayPorts=no -L 127.0.0.1:<port>:127.0.0.1:<port> -- <dest> cat`, with `ServerAliveInterval=15` and `ServerAliveCountMax=3`. Its stdin is a pipe from desk. When desk exits for any reason, a crash included, the pipe closes, `cat` on the box ends and so does ssh, unless a connection is still open through the forward (see Checked). It's up when a request through it gets an answer (401 without a session). It retries with backoff from 1 s to 60 s, but never after a changed host key or a port a stranger took here; a port its own old tunnel still holds is tried again.
  2. **One owner of machine state.** `src/machines/index.ts`, `createMachines(...)`, holds the setups and the tunnels. `src/http/machines.ts` serves FV's routes, behind the guard as owner routes. `serve.ts` creates it, spreads the routes, starts the tunnels of ready machines once the port is taken, and stops them on shutdown and on the dev drain. FV's package is registered in `packages/index.ts`.
  3. **The terminal's way in.** `link.sock` gains the same handlers under `/machines/`. It's the owner-only channel `desk link` already uses (0600 in a 0700 folder, which sandboxed commands can't reach), and machine actions are owner actions. A one-parameter change to `serveLinkSocket`, with that why in a comment.
  4. **`desk remote`.** `args.ts` and `main.ts` dispatch to new `src/cli/remote.ts`: `add` prints each step, asks y/n and prints the output; `ls`, `open`, `update` and `remove`. With no desk running here it says: "desk isn't running on this laptop. Start it with `desk`, or run `desk link --tunnel` on the box and follow what it prints."
  5. **Open.** `desk link` on the box, the code check, the URL built here, and the Open button and command.
- **FU: Ask desk about a failed step (1 commit),** after FD: a web-only button in FV's package that opens a new thread with the draft.
- **SH** (signin.md), when `src/http/routes.ts` is free of wave 3's CK and the secrets wave's WA0. It's signin.md's package, listed here because this increment should wait for it before it's called done.

#### Build order

| Wave | Packages | Needs |
|---|---|---|
| 2a | FT commit 1 merges first, alone. Then FT, FB, FC and FV in parallel. | Increment 1 |
| 2b | FD | FT, FB, FC, FV |
| 2c | FU · SH | FD; SH also needs `routes.ts` free |

File ownership in wave 2a, so no two packages edit one file:
- **FT:** new `src/service/*`, `src/cli/args.ts`, `src/main.ts`, `src/cli/doctor.ts`, `src/config.ts`, `src/serve.ts`, `src/sandbox/index.ts` (commit 5 only), `test/sandbox/audit.test.ts`, new `test/service/*`, `test/cli/main.test.ts`, `test/cli/doctor.test.ts`.
- **FB:** new `src/machines/dest.ts`, `records.ts`, `ssh.ts`, `known-hosts.ts`, new `test/machines/fake-ssh.ts` and `test/machines/{dest,records,ssh,known-hosts}.test.ts`.
- **FC:** new `src/machines/release.ts`, `plan.ts`, `setup.ts`, and `test/machines/{release,plan,setup}.test.ts`.
- **FV:** new `src/web/packages/machines/*` and `test/web/machines.test.tsx`. It doesn't edit `test/web/dom.ts`.

The guard-rail edits, each minimal with a why-comment, and each on an `owner/` branch: `test/sandbox/audit.test.ts` and `src/sandbox/index.ts` (FT); `src/main.ts`, `src/config.ts` and `src/serve.ts` (FT, then FD); `src/http/link.ts` (FD); `src/http/guard.ts` only through SH.

#### Golden paths

G130 to G134 with `desk remote`. In this increment G134 takes no final backup (M7's `desk backup` doesn't exist yet), and the box's `~/.desk` stays unless you confirm. Also:
- **G156:** after `desk service install`, log out and back in, or reboot; desk answers on its port.
- **G157:** add a box whose user can't run `bwrap`. The root step shows its command, desk doesn't run it, and after you run it, "I ran it" goes on.
- **G158 (I already run desk there):** on a box running desk by hand on 4141, `desk remote add` finds it, offers the service on 14151, and opens it signed in. Nothing is uploaded.
- **G159 (no desk on the laptop):** on the box, `desk service install`. On a laptop without desk, paste the printed ssh line. The key ssh asks about matches one the box printed. The printed link signs the browser in.
- **G239 (first connect):** the trust card's fingerprint equals `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the box, and it says "matches the key your own ssh already trusts" when your `known_hosts` has the host.
- **G240 (changed key):** after an add, give the box a new host key (move `/etc/ssh/ssh_host_*` aside, run `sudo ssh-keygen -A`, restart sshd). The tunnel stops and doesn't retry, the card shows both fingerprints, and nothing runs until "Check the new key" and Trust.
- **G241 (injection):** `desk remote add -oProxyCommand=touch\ /tmp/x` and `desk remote add 'a;touch /tmp/x'` are refused before any ssh runs, and `/tmp/x` doesn't exist.

#### Checked (to fill in while building)

- That the probe with every login method off records the key in the throwaway file and exits before any authentication, on Ubuntu 22.04 and 24.04's OpenSSH and on macOS's.
- That `ControlPath=none` on the command line wins over a `ControlMaster auto` in your config.
- That the tunnel ends within a minute of desk being killed with `-9`, with a browser tab open through it. **It doesn't** (macOS's OpenSSH 9.6p1, against a loopback SSH server). With nothing open through it, ssh is gone within 500 ms. With one connection held open, `cat` ends and the session closes, but ssh lives on under pid 1, keeps listening on the port and keeps carrying data until that connection closes; then it ends within a second. So the tunnel keeps each ssh's pid in `$DESK_HOME/machines/<id>.tunnel.pid`, and a restarted desk that finds the port taken while that pid still runs shows `port-taken` with the reason and tries again, up once the tab has closed. It doesn't end the old ssh: checking that a pid is still that ssh needs `ps`, a new spawn site, which is the owner's to approve.
- Which `launchctl` domain (`gui/<uid>` or `user/<uid>`) keeps an agent running when installed over SSH with nobody at the Mac's screen.
- What Ubuntu 24.04's stock `bwrap` does under `kernel.apparmor_restrict_unprivileged_userns=1`, and what the root step must then say.
- That OpenSSH runs a remote command in the home folder, so relative paths land in `~/.local/bin`.

### Increment 3: sync

You pair the machines. Each shows the other's threads in its sidebar with a badge, read-only, and reads them offline. Sync runs both ways, and each machine sends only events it wrote.

- **FA3: the clock across machines, and threads kept on one machine (1 to 2 commits),** moved here from FA commit 3:
  - `clock.observe(at)` advances the clock on a received event, at most 5 minutes past the wall clock;
  - `newestAt` becomes the newest of each origin's last stamp: one indexed lookup per origin through `UNIQUE (origin, origin_seq)`, so a received stamp never makes this machine's next stamp sort before its own last one;
  - local-only threads write under `<node>:local`, with a per-workspace "keep on this machine" setting.
  - **Why it moved:** until sync, no machine receives another's events, so `observe` would have no caller. It rewrites nothing stored, and a thread's scope is fixed when it's created. So it only has to merge before the first pairing.
- **FH:** pairing and the link, as written.
- **FI:** copied logs, as written, plus the copy check from FP commit 3. Two different event ids at one `(origin, originSeq)` stop the link with "looks like a copy", instead of failing on the unique index. This also catches a database copied before FA2.
- **FJ commit 1:** redactions apply on insert. It's needed from the first sync, or a redaction that reaches a copy before its target would leave the secret there. FJ commits 2 and 3 move to Increment 5.
- **FK:** the sidebar badge and the read-only view. The mirror's timeline uses FA1's `threadOrder`, since a copy's arrival order can differ.
- **Golden paths:** G139, G141 and G142. G153 waits for FJ commit 3 in Increment 5. Until then, a redaction doesn't rewrite the laptop's backups of a box (FC commit 3), and the redaction notice says so.

### Increment 4: exe.dev, then AWS

FE, then FF, then FG, as written. FE gains the exe.dev invite link from "Referrals", as a package that's off with one switch. Golden paths: G135 to G138 and G150 to G152.

### Increment 5: run on the other machine

FL and FM, as written, with FJ commits 2 and 3 (a laptop's redaction of a server thread while the server is offline; deletion everywhere). FN stays optional. Golden paths: G140, G143 to G145, and G153.
