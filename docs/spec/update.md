# Update: `desk update` and the daily check (v0.1.x)

Status: **built, 2026-12-19** (package UPDATE). Issue #70: the owner asked "what mechanism do people have to updating their harness?", then "address these issues". Until now the only way was running `install.sh` again.

This is the small path for v0.1.x. The full design, with the launcher, releases you switch between, safe mode and merging your own edits into upstream, stays in `docs/spec/m7.md` ("Upstream updates") for v0.2. Nothing here conflicts with it: M7's launcher replaces this command's swap.

Read first: `docs/principles.md`, `install.sh`, `scripts/build.ts`, `src/service/`, `src/settings/file.ts`.

## `desk update`

1. **Refuses from a source checkout.** A desk run by `bun run dev` or `bun src/main.ts` says to `git pull` instead, and changes nothing.
   Likewise a binary whose real path is inside a Homebrew Cellar (`/Cellar/desk/`): every mode changes nothing and says `installed with Homebrew, run \`brew upgrade desk\``; the update notice in the page says the same.
2. **Finds the newest release** of `taimoorchatha/desk`:
   - first through GitHub's releases API over https, with no credentials (`/repos/taimoorchatha/desk/releases/latest`), which works once the repo is public;
   - if that answers 404, as it does for a private repo, through `gh release view`, as the README's private install does. With no `gh`, it says so. gh is looked up only in fixed system folders (`/usr/bin`, `/bin`, `/usr/local/bin`, `/opt/homebrew/bin`), never on desk's PATH, which can start with a workspace folder where a model command could plant one, and the lookup lives in `src/service/gh.ts`, a guard rail. It runs by absolute path through the service's runner (`runCommand`), the one place outside the sandbox the audit test lets start the owner's programs, so it gets `HOME` but none of desk's environment: it uses the sign-in `gh auth login` saved, not `GH_TOKEN`.
   - The tag must look like `vX.Y.Z` (or `vX.Y.Z-pre`); anything else is refused.
3. **Says nothing changed** when the newest release isn't newer than this binary.
4. **Downloads** this platform's binary (`desk-X.Y.Z-<os>-<cpu>`, the names `scripts/build.ts` writes) and `SHASUMS256.txt` into a fresh temp folder inside `DESK_HOME`, removed at the end whatever happens.
5. **Refuses unless the hash matches** the line for that file in `SHASUMS256.txt`. The line must be a plain hash and name, as `install.sh` requires. This checks the download against the same release's list, nothing more (audit finding B-25 applies here too).
6. **Refuses unless the new binary starts here:** it is run with `--version` and must print `desk X.Y.Z`, the release's own version, so another CPU's build, or another release's binary under this name, is refused with nothing changed.
7. **Keeps the current binary** as `desk.previous` beside it, then **swaps the new one in by rename**: each file is first copied beside its target, then renamed over it, so a running desk and a crash both see a whole file.
8. **Restarts the login service** if one is installed: `launchctl kickstart -k` on macOS, `systemctl --user restart` on Linux. The unit is not rewritten, so its port and workspace stay. Without a service it says to restart desk.
9. **Prints** the old and the new version.

- **`desk update --check`** only reports: the newest version and whether it is newer. It downloads nothing.
- **`desk update --rollback`** swaps `desk.previous` and `desk`, so a second rollback undoes the first, restarts the service the same way, and prints the version now running. With no `desk.previous` it says so. If the new `desk` won't start at all, `~/.local/bin/desk.previous update --rollback` is the recovery: run as `desk.previous`, it swaps with the `desk` beside it.
- **`desk uninstall`** removes `desk.previous` and any `.swapping` copy a cut-short swap left, beside the binary.
- **It never runs on its own.** Nothing in desk calls it.

## The daily check in the running desk

- **The setting `updates.check`** in `settings.json`, on by default. Settings shows one switch, "Check for updates once a day", saying it contacts GitHub.
- **At most once a day:** the page asks `GET /api/update`; desk answers from `$DESK_HOME/update-check.json` unless the last attempt is more than 24 hours old, and only then asks GitHub's API over https, as in step 2 but never through gh: gh runs synchronously and would hold desk's whole event loop, every tab, stream and approval, until it returned. So while the repo is private (404) the daily check knows of no update, and `desk update --check` in a terminal is the way to look. A failed attempt counts, so an unreachable GitHub is not asked again for a day. With the switch off, or a `settings.json` that doesn't parse or fails the schema (which could hide an owner's "off"), desk contacts nothing and answers that no update is known. A desk run from a source checkout never asks either, since `desk update` refuses there; in dev mode the fake release server below stands in for GitHub.
- **The status bar** shows a small muted "Update available: vX" while one is known. Its popover shows the command, `desk update`. It downloads nothing.

## Tests (offline)

- **A fake release server** stands in for GitHub: `DESK_UPDATE_FAKE=http://127.0.0.1:PORT` replaces both the API and the download address, honoured only with `DESK_DEV=1` and a loopback `http` origin, as `DESK_CHATGPT_FAKE` is.
- A fake `gh` and a fake service host (`test/service/host.ts`) record what would run.
- Covered: the newest release found and installed, `desk.previous` kept; a hash mismatch refused with nothing changed; rollback, twice; the source-checkout refusal; the service restarted on each OS, and not when none is installed; the daily check's timing and its switch; the status item and the switch on the page.

## Not in this spec

- `--to vX`, attestations, and merging the owner's own edits: M7.
- Updating a remote box: `desk remote update NAME` (cloud.md).
- Checking the downloaded binary against anything but its own release's checksums.
