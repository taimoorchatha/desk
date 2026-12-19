// gh, for `desk update` while desk's repo is private (docs/spec/update.md).
// It lives in src/service/, a guard rail, because it runs outside the sandbox
// as the owner, and what it downloads it also vouches for: on this path the
// hash is checked against a SHASUMS256.txt the same gh supplied.
import { runCommand } from "./index.ts";

// desk's own PATH can start with a workspace folder (bun run puts
// node_modules/.bin first, and Bun.which resolves a relative entry against the
// current folder), where a model command could plant a `gh`. So gh comes from
// fixed system folders only, as git does in src/checkpoints/git.ts.
export const GH_FOLDERS = "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin";

// By absolute path through the service's runner, with HOME but none of desk's
// environment, so gh finds the sign-in `gh auth login` saved and not GH_TOKEN.
export function runGh(args: string[]) {
  const gh = Bun.which("gh", { PATH: GH_FOLDERS });
  if (!gh) return { code: 127, stdout: "", stderr: "gh is not installed" };
  return runCommand([gh, ...args]);
}
