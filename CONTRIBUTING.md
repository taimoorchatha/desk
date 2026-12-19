# Contributing to desk

Thank you for helping. **Start with an issue** that says what you want to change and why, so we can agree on the shape before you write code.

## Read these first

- `docs/principles.md`: desk has no fixed shape. A small core runs the mechanism, and everything else, even what desk ships, is an optional, replaceable package. When a spec and a principle disagree, the principle wins.
- `CLAUDE.md`: the code rules and the invariants no change may break. It is written for coding agents, and it applies to people too.
- `docs/spec/release-v0.1.md`: the spec being built now.

## Set up

You need Bun 1.4.5, git, and Python 3 for the commit hook. ripgrep is optional.

```sh
bun install
git config core.hooksPath .githooks
```

The second line turns on the pre-commit hook, which refuses a commit over the size limit below.

## Work

- `bun run dev` runs desk from the checkout, with its data in `~/.desk-dev`. It finds a model key in `~/.env`, the connect screen or `ant auth login`, and otherwise uses the fake model. Edits under `src/web/` reload in the browser; other edits restart desk once running commands finish, waiting up to a minute.
- `bun run dev` opens one signed-in browser tab the first time it starts on macOS; set `DESK_DEV_NO_OPEN=1` to skip it. `bun run dev link` prints a fresh sign-in link for it.
- `bun test` runs every test, offline, on the fake model. On a busy machine, add `--timeout 20000`.
- `bun run typecheck` checks the types.
- `bun src/main.ts doctor` checks your machine.
- `bun run build` builds the binaries into `dist/`.

## Commits

- **At most 150 lines of code and 150 lines of tests per commit.** Larger work becomes a series of commits, each with green tests. The hook checks this; don't bypass it with `--no-verify`.
- **Tests and typecheck pass** before each commit.
- **Conventional messages,** such as `feat(store): …` or `fix(cli): …`, with the why in the body.
- **No new dependency** without the owner's agreement in the issue.
- **No file over 500 lines.** Plain, linear code, with comments only for why.
- **Guard rails need the owner's approval:** `src/sandbox/`, `src/permissions/`, `src/http/guard.ts`, `src/http/link.ts`, `src/dev.ts`, `src/main.ts`, `src/serve.ts`, `src/config.ts`, `package.json`, `bun.lock`, `bunfig.toml`, `.githooks/`, `node_modules`, `src/service/`, `src/machines/ssh.ts`, `src/machines/known-hosts.ts`, `src/cli/open.ts`, `src/checkpoints/git.ts`, `src/pool/procs.ts`, `src/pool/watch.ts`, `src/pool/probe`, `src/cli/remote.ts`, `src/cli/doctor.ts`, `src/tools/paths.ts`, `src/trust/`, `test/sandbox/`, the release files `.github/`, `scripts/`, `install.sh`, `.npmrc`, `.gitattributes`, `.gitignore` and `dist/`, and the sign-in files `src/http/setup.ts`, `src/http/sessions.ts`, `src/http/signin.ts`, `src/http/signin-dialog.ts` and `src/http/client-process.ts`, and the terminal's `src/terminal/` and `src/http/terminals.ts`. The list mirrors `GUARD_RAILS` in `src/sandbox/index.ts`, and `test/contributing.test.ts` fails when one is missing here. Say in the issue if your change needs one.
- **Sign off every commit** with `git commit -s`. The `Signed-off-by` line says you agree to the Developer Certificate of Origin 1.1 (https://developercertificate.org/): you wrote the change, or have the right to submit it under the project's licence.

Contributions are licensed under Apache-2.0, like the rest of desk.

Everyone taking part is expected to follow `CODE_OF_CONDUCT.md`.

## Security problems

Don't open an issue; follow `SECURITY.md`.
