# Release v0.1 spec: something you can share

Goal: a person who has never seen desk installs it with one command, connects a model in the browser, and gets a first reply within two minutes. Everything they do is sandboxed (M3). This is the first shareable version.

Comes after M2 and M3. Out of scope: always-on service install (M4), self-editing (M7), plugins (M8), sync (M9), and providers other than Anthropic, which get their own spec.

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

### W: binaries and the release pipeline (3 commits)

- **Build:** `scripts/build.ts` runs `bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig` for `darwin-arm64`, `darwin-x64`, `linux-x64` and `linux-arm64`, from one machine (Bun cross-compiles). The web UI is embedded through the HTML import. Output is `dist/desk-<version>-<target>` plus `SHASUMS256.txt`.
- **Release workflow:** `.github/workflows/release.yml` runs on a `v*` tag. It runs the tests and typecheck, builds every target, writes checksums, adds a GitHub artifact attestation per binary (`actions/attest-build-provenance`), and publishes a GitHub Release. Pin every action to a commit SHA.
- **`install.sh`:**
  - Detect the OS and CPU.
  - Download the matching binary and `SHASUMS256.txt` from the latest release, or from `DESK_VERSION`.
  - **Refuse to install on a checksum mismatch.**
  - Install to `~/.local/bin/desk` and say how to add that folder to PATH.
  - Never use sudo.
- **Signing:** macOS binaries are unsigned in v0.1. A curl download has no quarantine flag, so Gatekeeper doesn't block it; the README notes this. Developer ID and notarization are a later item that needs the owner's Apple account.
- **Tests:**
  - `install.sh` against a local HTTP server: the right file, mismatch refusal, an unknown platform.
  - The compiled binary passes G1 to G12 in the UAT run.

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

## Done means

- A tagged release builds in CI with checksums and attestations.
- `install.sh` installs the right binary on this Mac.
- **Running the installed binary on a fresh `DESK_HOME`:**
  - the connect screen appears;
  - a pasted key works;
  - G1 to G27 pass in Chrome;
  - `desk doctor` is all green.

Making the repository public is the owner's decision. `install.sh` needs public release downloads, so test it against a local server until then.
