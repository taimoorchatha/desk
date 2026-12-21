# Release v0.1 spec: something you can share

Goal: a person who has never seen desk installs it with one command, connects a model in the browser, and gets a first reply within two minutes. Everything they do is sandboxed (M3). This is the first shareable version.

Comes after M2 and M3, built in two waves once P merges: **wave A** Q (M3), U, V, Z and AA; **wave B** S (M3) after Q; Y after Z, since Y's pickers sit in Z's per-pane composer; and AB then AC, chats talking to chats (P0, docs/spec/chats.md), after Q. X is written last, from the finished behaviour. Out of scope: always-on service install (M4), self-editing for installed copies (M7, the next release), plugins (M8), sync (M9), and providers other than Anthropic, which get their own spec.

## Packages

### U: connect a model in the browser (2 commits)

- **Connect screen.** When desk starts with no working credentials, the UI shows a "Connect a model" screen instead of the fake-model banner:
  - **Paste an Anthropic API key.** `POST /api/credentials {provider: "anthropic", apiKey}` makes a real `listModels()` call. On success it saves the key to `$DESK_HOME/credentials.json` (mode 0600) and switches the running model from fake to Anthropic without a restart. A failure shows the API's reason ("invalid key", "no credit").
  - **Or sign in** with `ant auth login` in a terminal, then press "Check again".
  - **Or try the fake model,** marked as canned.
  - A link explains that Max, Ultra and Team plans include monthly API credits.
- **Key handling.** The key is never returned to the browser, logged, or stored in the event log. `GET /api/status` reports only `{llm, provider, keySource: "env" | "file" | "ant-profile" | null}`.
- **Credential order:** `ANTHROPIC_API_KEY`, then `credentials.json`, then the `ant` profile.
- **Tests:** a bad key is refused with its reason; a good key, via a fake fetch, switches the mode; the key never appears in any response body or in `/api/log`.

### V: the `desk` command (2 commits)

- **Commands:**
  - `desk`: start and open the browser.
  - `desk --version`, `desk --help`.
  - `desk --port N`, `desk --workspace PATH`.
  - `desk doctor`: checks the sandbox, credentials, port, data folder permissions, Bun version, the `rg` and `git` binaries, and disk space. It prints one line per check with how to fix each failure.
- **Flags win over environment variables,** which win over defaults.
- **Version:** read from `package.json` at build time and shown in `/api/status` and the UI footer.

### Notes from V, as built
- **Flags go into the environment before `config` loads.** `config.ts` reads the environment as it loads, so `main.ts` imports nothing that loads it until the command line is read. `--port` and `--workspace` are written into `DESK_PORT` and `DESK_WORKSPACE`, then `config.ts`, the doctor, `desk link` and the server (`src/serve.ts`) are imported. So a flag wins over a bad variable, `--help` and `--version` work whatever the environment holds, and a bad variable prints one plain line and exits 2.
- **`desk link` (issue #17).** The running desk listens on `$DESK_HOME/link.sock`, made 0600 through the umask inside the 0700 data folder, and answers `POST /link` with a fresh one-time setup link.
  - **The browser guard doesn't cover this socket;** its file permissions do, because no browser can reach a unix socket. Sandboxed commands can't reach it either: DESK_HOME is hidden from them, and unix sockets are closed.
  - **A new link replaces the old one,** so at most one unused link exists at a time, each good for its own 10 minutes. `setup-code` always holds the newest.
  - **`src/http/link.ts` is a guard rail,** because it hands out sessions.
  - **From a checkout,** `bun run dev link` asks the dev desk in `~/.desk-dev`.
  - The signed-out page says to run `desk link`.
- **`desk doctor`** prints one `ok` or `FAIL` line per check and exits 1 if any fails.
  - **The sandbox check runs a real command** through `sandboxedSpawn`. It must write its workspace and fail to read a file the policy hides.
  - **The model check** lists models through the adapter `main.ts` serves with. When U's credential order lands, the doctor must build its model the same way.
  - **A port that already serves this DESK_HOME's desk passes,** recognised by the guard's 401 and by `$DESK_HOME/link.sock` answering (a GET there is a 404 and mints no link), so the doctor is green beside a running desk. A desk with its data in another folder fails the check. `desk` itself sets `reusePort: false`, so a second desk on a served port exits 1 rather than sharing it.
  - **The Bun check** compares versions only when desk runs from source. A compiled binary runs the Bun built into it, so the line reads `ok  bun: built in (1.4.5)`.
  - **The data folder** must be owned by you and closed to others, or not exist yet. **Disk space** wants 1 GB free where DESK_HOME lives.
- **Not done:** `desk` opens the browser only on macOS, as before. Linux prints the link.
- **Sign-in as built, since V (docs/spec/signin.md "As built").**
  - **`desk link` still prints a link that works once, within 10 minutes,** but `/setup` now answers 302 to `/#s=<token>`, a second secret the page keeps, and refuses a link opened by another user's program or one of desk's own children. A sign-in window is the other way in; `desk link` is what the signed-out page offers when no window can open.
  - **`desk link --revoke-all`** signs every browser out and prints how many. Sessions last 30 days.
  - **`desk open`** (hosted.md VA1) asks the running desk for a fresh link and opens it on macOS, or prints it. `bun run dev` opens one signed-in tab the same way.
  - **`link.sock` stays an exception to invariant 6:** its file mode guards it, and it hands out sessions, so `src/http/link.ts` remains a guard rail.

### W: binaries and the release pipeline (3 commits)

- **Build:** `scripts/build.ts` runs `bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig` for `darwin-arm64`, `darwin-x64`, `linux-x64` and `linux-arm64`, from one machine (Bun cross-compiles). The web UI is embedded through the HTML import. Output is `dist/desk-<version>-<target>` plus `SHASUMS256.txt`.
- **Release workflow:** `.github/workflows/release.yml` runs on a `v*` tag. It runs the tests and typecheck, builds every target, writes checksums, signs and notarizes the macOS binaries (below), adds a GitHub artifact attestation per binary (`actions/attest-build-provenance`), and publishes a GitHub Release. Pin every action to a commit SHA.
- **`install.sh`:**
  - Detect the OS and CPU.
  - Download the matching binary and `SHASUMS256.txt` from the latest release, or from `DESK_VERSION`.
  - **Refuse to install on a checksum mismatch.**
  - Install to `~/.local/bin/desk` and say how to add that folder to PATH.
  - Never use sudo.
- **Signing (as built, SIGN):** the release signs both macOS binaries with the owner's Developer ID and has Apple notarize them, so a binary downloaded with a browser opens too.
  - **Where:** the `sign-macos` job, on `macos-latest` after `build` and before `attest`, in the GitHub environment `release`, with `contents: read` only. It is the only job that sees the signing secrets; the build, which runs third-party package code, still sees none. It checks the build's `SHASUMS256.txt`, imports the certificate into a keychain made for the job, signs each `desk-*-darwin-*` with `codesign --force --timestamp --options runtime --entitlements scripts/macos-entitlements.plist --identifier desk`, checks it with `codesign --verify --strict` and that the signature names a Developer ID with a timestamp and the hardened runtime, then zips it with `ditto` and sends it to `xcrun notarytool submit --wait`. Anything but `Accepted` fails the job and prints Apple's log. It writes `SHASUMS256.txt` again (signing changes the darwin binaries) and uploads `dist-signed`, which `attest` (still running `sha256sum -c`) and `release` publish. An `always()` step deletes the keychain and every secret file. The signed arm64 binary's `desk doctor` runs in a separate job, `check-macos`, with no environment and `contents: read`, because it runs the build's code: deleting the files doesn't clear the secrets from the VM's memory, so the VM that held them never runs third-party package code. `attest` waits for it.
  - **No stapling.** A bare binary has nowhere to hold a ticket, so Gatekeeper looks it up online the first time a quarantined copy runs. `install.sh` and `desk update` download with curl and fetch, which set no quarantine flag, so they never needed it.
  - **Entitlements:** only `com.apple.security.cs.allow-jit`. Checked on an Intel Mac with the darwin-x64 build, ad-hoc signed with the same flags: with no entitlements `desk --version` works but `desk doctor` and the server stop with "bun:ffi requires the JIT", and a JavaScript loop ran about 5 to 6 times slower (7.0 s against 1.2 s); with allow-jit alone, `--version`, `doctor` and the server all work. Bun's own signature also grants `allow-unsigned-executable-memory`, `disable-executable-page-protection`, `disable-library-validation` and `allow-dyld-environment-variables`; desk needs none of them (its `bun:ffi` calls load only Apple's system libraries), and each weakens the hardened runtime. The `check-macos` job's doctor step checks the same on Apple silicon before anything is published.
  - **The identifier is `desk`,** not the file's versioned name, so macOS sees one program across updates.
  - **Secrets,** all in the `release` environment: `MACOS_CERT_P12` (the Developer ID Application certificate and its key as a `.p12`, base64), `MACOS_CERT_PASSWORD` (that file's password), `NOTARY_KEY_P8` (the App Store Connect API key's `.p8`, base64), `NOTARY_KEY_ID` and `NOTARY_ISSUER_ID`. A missing one fails the job with its name, so no unsigned macOS release can be published. They are written only to files in `$RUNNER_TEMP` with `umask 077`, never echoed, and the `.p12`'s password reaches only `security import`, which takes it no other way.
  - **The owner's one-time setup:**
    1. In the Apple Developer site, Certificates, create a **Developer ID Application** certificate (a certificate signing request from Keychain Access, Certificate Assistant). Install it, then in Keychain Access export the certificate with its private key as a `.p12` with a strong password.
    2. In App Store Connect, Users and Access, Integrations, App Store Connect API, create a **team key** with the **Developer** role. Download the `.p8` (it can be downloaded once) and note its key ID and the issuer ID shown above the list.
    3. In the repository's Settings, Environments, create the environment `release` (optionally limited to `v*` tags), then add the five secrets to it:
       ```sh
       base64 -i desk-developer-id.p12 | gh secret set MACOS_CERT_P12 -R taimoorchatha/desk --env release
       gh secret set MACOS_CERT_PASSWORD -R taimoorchatha/desk --env release
       base64 -i AuthKey_XXXXXXXXXX.p8 | gh secret set NOTARY_KEY_P8 -R taimoorchatha/desk --env release
       gh secret set NOTARY_KEY_ID -R taimoorchatha/desk --env release
       gh secret set NOTARY_ISSUER_ID -R taimoorchatha/desk --env release
       ```
       `gh secret set` asks for the value when nothing is piped in, so the password and IDs never land in shell history. Then delete the `.p12` and `.p8` copies you no longer need.
  - **Not checked here:** the job itself, which needs the secrets and GitHub's macOS runner. `test/workflows.test.ts` holds its shape, and runs its missing-secret check. The first tagged release after the setup is its real test.
- **Tests:**
  - `install.sh` against a local HTTP server: the right file, mismatch refusal, an unknown platform.
  - The compiled binary passes G1 to G12 in the UAT run.

### Z: panes and tabs (3 commits; the layout shell as a built-in package)

- **The layout is a tree.** A pane is either a leaf holding tabs or a split of two child panes, horizontal or vertical, with a draggable divider. A tab holds an item: `{kind: "chat", thread}` in v0.1. Later packages add other kinds through the `panel` slot, such as a diff view or a terminal.
- **One pane is "main".** It follows the URL's thread.
  - Opening a chat that is already open anywhere focuses that tab.
  - Otherwise the chat opens as a new tab in the main pane.
  - Opening a chat never replaces the tab you're working in.
- **Opening, moving and closing:**
  - Ctrl or Cmd-click a thread in the sidebar opens it in a new split to the right.
  - Drag a tab onto a pane's edge to split that way, or onto its middle or tab bar to move it there.
  - A tab's menu has Split right, Split down and Close.
  - Closing the last tab of a pane removes the pane.
- **Everything is per pane:** each pane has its own composer, with Y's pickers, plus its own scroll position, Stop button and steer or queue hint. Keyboard focus follows the pane last clicked.
- **Keyboard:**
  - Cmd/Ctrl+\ splits right.
  - Cmd/Ctrl+W closes the tab.
  - Cmd/Ctrl+1 to 9 focuses a pane.
  - Ctrl+Tab cycles the tabs in a pane.
- **Saved layout.** The tree is saved in `localStorage`, so a reload restores it. Tabs of threads that no longer exist are dropped.
- **Narrow screens.** Below 700 px the open tabs show as one scrolling list of rows (`docs/spec/mobile.md`), unless Settings → Appearance → Layout is Panes, which keeps the splits collapsed into one pane of tabs. The saved tree is kept for wider windows either way.
- **One socket for everything.** Every open thread is carried by the browser tab's one WebSocket, as the plan says: subscribe and unsubscribe per thread, and resume from the cursor. Check whether `src/web/socket.ts` and `src/http/live.ts` already do this. If not, add it here, and never open a socket per pane.
- **It's a package.** The pane shell is a built-in package filling the core's single `shell` slot, so the owner can replace or remove it (docs/spec/ui-packages.md). With it removed, desk falls back to today's single chat view.
- **Tests (component and store level, offline):**
  - The tree operations (split, move, close, collapse) keep a valid tree.
  - Opening an open thread focuses it rather than duplicating it.
  - Reload restores the layout.
  - Two panes stream two threads at once over one socket.
  - Stop in one pane doesn't affect the other.
- **Golden paths:** G29 to G32 in docs/uat/golden-path.md:
  - two chats side by side, both replying at once;
  - a drag to split;
  - a reload that keeps the layout;
  - the narrow-screen collapse.

### AA: dev mode that doesn't interrupt you (2 commits)

Self-editing is a core feature. In v0.1 it works when desk runs from a source checkout (`bun run dev`); M7 brings it to installed copies. Today `src/dev.ts` kills and restarts desk on any save under `src/`, which cuts off every running reply and command in every thread. AA fixes the two worst parts:

- **UI edits hot-reload.**
  - Changes under `src/web/` never restart the server. The page is served with Bun's HMR (`development: {hmr: true}` on the HTML import), so the browser swaps modules in place.
  - Open threads, panes and composer drafts stay as they are.
  - Check that Bun 1.4.5's HMR works through desk's Host/Origin/session guard and its CSP, and adjust the CSP only as far as HMR needs in dev mode.
- **Server edits restart at a safe point.**
  - **Settle first.** On a change outside `src/web/`, dev.ts waits until no change has arrived for 1 s, so a multi-file save restarts once.
  - **Then ask desk to drain.** dev.ts sends a local-only drain signal (`SIGUSR2`). The reply coordinator then:
    - starts no new model request or tool call;
    - lets running tool calls finish, up to 60 s;
    - lets a streaming model turn end, up to 60 s;
    - then exits cleanly.
    - Anything still running after that is cut, as today. The log resumes owed replies after the restart (G22's path).
  - The UI shows "desk is restarting after a code change" while it waits, and reconnects from its cursor afterwards.
- **A broken edit doesn't leave you without desk.**
  - If the new process exits within 10 s of starting, or doesn't answer `/api/status` in that time, dev.ts prints the error and keeps watching. The next save tries again.
  - The browser shows "desk failed to start after a code change; fix it and save" in place of a dead page.
- **Tests:**
  - A save under `src/web/` doesn't restart the server.
  - Three saves within 1 s give one restart.
  - A drain lets a running command finish, and the reply resumes after the restart.
  - A file that fails to start leaves dev.ts watching and recovers on the next good save.
  - The drain signal is ignored outside dev mode.

### Y: model and effort under the composer (2 commits)

- **Two pickers beside the send hint:**
  - **Model:** from `listModels()`, fetched once at start and refreshed by "Check again" on the connect screen. The fake model shows as "fake (canned)".
  - **Effort:** the levels the chosen model supports. The default is `medium` for `claude-opus-5-5`.
  - Both are disabled while a reply is running.
- **New threads** use the pickers' current values. The last values used are remembered in `localStorage` as the default for the next thread.
- **Changing effort mid-thread** appends `thread.effort_changed {effort}`, which applies from the next reply.
  - The request builder sends it as the per-message effort system message (beta), so the cached prefix still holds.
  - Before building, check the exact request shape with the Claude API docs, and that `claude-opus-5-5` accepts it.
  - If the model doesn't support per-message effort, fall back to the top-level `output_config.effort`. The cache then restarts.
- **Changing model mid-thread** appends `thread.model_changed {model}`, which applies from the next reply.
  - Earlier thinking blocks are passed back unchanged, and the API drops those the new model can't read.
  - The UI says once, in the timeline: "Switched to <model>. This reply re-reads the whole thread without the cache."
  - Tools and the system prompt stay as pinned at `thread.created`.
- **Both events are ordinary log events.** The request builder stays pure: the same events give the same bytes. `src/types.ts` gains the two event types.
- **Tests:**
  - A thread created with each picker value sends that model and effort.
  - An effort change keeps request N a prefix of request N+1, apart from the appended system message.
  - A model change sends the new model, keeps the old thinking blocks, and shows the note once.
  - The pickers are disabled while a reply runs.

### AB and AC: chats talking to chats (P0; 6 + 2 commits)

Specified in `docs/spec/chats.md`, which says what v0.1 builds and what waits for M5a.

### Notes from wave A, as built (Q, U, V, Z, AA)
- **U:**
  - "Check again" is `POST /api/credentials/check`; Y's model list refreshes from it.
  - `/api/status` keeps `defaultWorkspace`, `sandbox` and `version` beside U's fields.
  - "No credit" can't be detected at connect time; it shows on the first reply.
  - With `DESK_LLM=fake`, a fresh tab opens the connect screen, and UAT clicks "Try the fake model".
- **V:**
  - Server start-up moved to `src/serve.ts`.
  - `desk link` is a unix socket at `$DESK_HOME/link.sock`, mode 0600. It's a local channel guarded by file permissions, an exception to invariant 6.
  - `desk` opens the browser only on macOS; Linux prints the link.
  - `doctor`'s credentials check needs the network.
- **Z:**
  - The one socket already carries every thread, so there's no per-thread subscription.
  - Chrome keeps Cmd/Ctrl+W, Ctrl+Tab and Cmd+1 to 9 for its own tabs. Those shortcuts work in an installed app window, and G29 to G32 use the mouse.
  - Moving a tab remounts its chat, so the draft and scroll reset per tab.
  - Each pane's composer has a `composer.action` slot, which is where Y's pickers go.
- **AA:**
  - desk sets no CSP yet.
  - In dev mode, Bun serves `/_bun/` (HMR) before desk's guard. Bun checks Host and Origin there, but not the session.
  - A server restart reloads the page, which loses composer drafts.
  - m3.md's accepted-risk wording now means "after 1 s of quiet".

### Notes from W, as built
- **The version lives in `package.json`** (0.1.0). W added it, and V reads it. The release job refuses a tag that isn't `v<version>`.
- **Attestations need a public repo.** GitHub doesn't attest builds in private repositories on Free, Pro or Team plans, so the release job can't run until the repo is public.
- **`install.sh` isn't published anywhere yet.** X's README points `curl -fsSL … | sh` at the raw file on the main branch, and the release workflow should also upload it as a release asset.
- **Binaries are about 92 to 112 MB.** `linux-x64` needs AVX2, so a `linux-x64-baseline` target can be added if anyone asks.

### X: docs for strangers (1 commit, no code)

- **`README.md`:**
  - What desk is, in two sentences.
  - Install, first run, connecting a model.
  - The safety model in plain words: sandbox, network off by default, approvals, rewind.
  - What isn't done yet, the licence, and how to report problems.
- **`SECURITY.md`:** how to report a vulnerability privately, what's in scope, and the threat model in five lines.
- **`CONTRIBUTING.md`:** start with an issue; DCO sign-off (`git commit -s`); the 150-line commit rule; the principles.
- **Licence files:** keep `LICENSE` and `NOTICE`, and add a third-party licence notice for the Bun runtime embedded in binaries.

### Notes from XB, as built (docs for strangers, written after the P1 packages)

XB rewrote `README.md` and `SECURITY.md` from the code, and checked each command, button label and path against it. Where the earlier text above differs, this is what the docs now say.
- **Install (VA).** `install.sh` installs the binary, then runs `desk service install` and `desk open`, so desk runs as the login service and a signed-in tab opens. `--no-service` installs the binary only, an existing service is left as it is, and `desk uninstall [--data]` undoes it. On Linux `desk open` prints the link, and the service needs `loginctl enable-linger`.
- **Sign-in.** README "Signing in" explains the window (four letters, two minutes), `desk link`, `desk link --revoke-all`, the 30-day sessions and Settings → "Browsers signed in". SECURITY.md "Signing in" says the window never asks for a password or for anything to be run, that a session is the cookie plus the page's own token, and lists signin.md's disclosed limits.
- **Guard rails.** README "Guard rails and their switches" lists each switch and where it lives: the shell (`DESK_UNSANDBOXED`, `DESK_READABLE`, `DESK_HIDE`), `permissions.json` (rules, `limits`, `peers`, `readEnvFiles`, `yolo`) and `settings.json` (`disabledTools`, `disabledPackages`), with Settings → Guard rails, its versions and its "Guard rails loosened" banner.
- **P1 features in the README:** moving a chat to another folder (Change, `/workspace`, Move back, the model's `change_workspace` card), branches (Edit in new branch, Retry in new branch, Branch from here, Alt+B and the arrow keys), `/btw` and `/subtask`, YOLO, and `desk remote`.
- **SECURITY.md** lists the five open Linux sandbox gaps from `docs/security/audit.md` (L-1 to L-5) plainly. Its old lines "sign-ins never expire" and "no sign-out yet" were stale, and it no longer says a page on another port could frame desk: guarded answers carry `X-Frame-Options: DENY` and the page refuses to run framed. desk still sets no Content-Security-Policy header.
- **README split (2026-12-20).** The owner found README.md too long, so it became a front page: what desk is, install, a features list, the commands, the screenshots and what isn't done. Its long sections moved, unchanged in substance, into `docs/guide/install.md` (install, updating, Linux, first run, signing in), `docs/guide/using.md` (connecting a model and each feature), `docs/guide/safety.md` (the safety model, guard rails and their switches, YOLO) and `docs/guide/remote.md` (`desk remote`). The README sections named in these notes now live there under the same names. `test/readme.test.ts` checks that the Commands table names every `desk` command and flag, and that every link in the README and the guides resolves.
- **Not done by XB:** G280 to G289 (golden paths for palette and Esc, search, themes, jump to latest, a large file's diff, disconnect a saved key and YOLO's switches), because `docs/uat/golden-path.md` is edited by TE in the same wave.

## Done means

- A tagged release builds in CI with checksums and attestations.
- `install.sh` installs the right binary on this Mac.
- **Running the installed binary on a fresh `DESK_HOME`:**
  - the connect screen appears;
  - a pasted key works;
  - G1 to G32 and G51 to G54 (chats talking to chats) pass in Chrome;
  - `desk doctor` is all green.
- **The docs match the build:** README.md, its guides in `docs/guide/` and SECURITY.md are the reference for install, sign-in, guard rails, YOLO, moving a chat, branches, `/btw` and `desk remote` (see "Notes from XB" above). Every command and button label they name works as written.

Making the repository public is the owner's decision. `install.sh` needs public release downloads, so test it against a local server until then.
