// `desk update` (docs/spec/update.md): replaces this binary with the newest
// release's once its hash matches, keeps the old one as desk.previous beside
// it, and restarts the login service. It runs only when the owner types it.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import packageJson from "../../package.json";
import { type Host, restartService, thisHost } from "../service/index.ts";
import { runGh } from "../service/gh.ts";
import { BREW_ADVICE, isHomebrewInstall } from "./homebrew.ts";
import { downloadChecked, type Gh, newestRelease } from "./release.ts";

export type UpdateOptions = {
  home: string;
  mode: "update" | "check" | "rollback";
  version?: string; // this binary's; tests give one
  arch?: string;
  gh?: Gh;
};

// Copied beside the target, then renamed over it, so a running desk and a
// crash both see a whole file, and the source may sit on another disk.
function replaceWith(source: string, target: string): void {
  const temp = join(dirname(target), `.${basename(target)}.swapping`);
  copyFileSync(source, temp);
  chmodSync(temp, 0o755);
  renameSync(temp, target);
}

function restartAfterSwap(host: Host): void {
  const service = restartService(host);
  if (service === "restarted") host.print("desk: restarted the desk service, on the same port and workspace");
  if (service === "none") host.print("desk: restart desk to run this version");
}

// A binary can match its checksums and still not start here (another CPU's
// build), or be another release's. Swapped in, it couldn't even run its own
// rollback, so it must first answer --version with the release's version.
function checkItRuns(host: Host, binary: string, version: string): void {
  chmodSync(binary, 0o755);
  const answer = host.run([binary, "--version"]);
  const said = answer.stdout.trim();
  if (answer.code === 0 && said === `desk ${version}`) return;
  const why = answer.code === 0 ? `it says ${JSON.stringify(said)}` : `it exits ${answer.code}: ${answer.stderr.trim()}`;
  throw new Error(`the v${version} binary didn't start as desk ${version} on this computer (${why}); nothing was changed`);
}

// Swaps desk.previous and desk, so a second rollback undoes the first. Run as
// desk.previous, the recovery when desk won't start, previous and execPath
// name the same file, so the swap is with the desk beside it.
function rollback(host: Host, previous: string): number {
  if (!existsSync(previous)) {
    host.print(`desk: there is no ${previous} to roll back to`);
    return 1;
  }
  const installed = host.execPath === previous ? join(dirname(previous), "desk") : host.execPath;
  const replaced = join(dirname(previous), ".desk.previous.swapping");
  copyFileSync(installed, replaced);
  renameSync(previous, installed);
  renameSync(replaced, previous);
  const now = host.run([installed, "--version"]).stdout.trim() || "the binary kept before";
  host.print(`desk: rolled back to ${now}; the binary it replaced is now ${previous}`);
  restartAfterSwap(host);
  return 0;
}

export async function runUpdate(options: UpdateOptions, host = thisHost()): Promise<number> {
  if (!host.compiled) {
    host.print("desk: this desk runs from a source checkout; update it with `git pull`");
    return 1;
  }
  if (isHomebrewInstall(host.execPath)) {
    host.print(`desk: ${BREW_ADVICE}`);
    return 1;
  }
  const previous = join(dirname(host.execPath), "desk.previous");
  if (options.mode === "rollback") return rollback(host, previous);

  const current = options.version ?? packageJson.version;
  const gh = options.gh ?? runGh;
  let release;
  try {
    release = await newestRelease(host.env, gh);
  } catch (err) {
    host.print(`desk: can't check for updates: ${(err as Error).message}`);
    return 1;
  }
  const isNewer = Bun.semver.order(release.version, current) > 0;
  if (!isNewer) {
    host.print(`desk: v${current} is the newest release`);
    return 0;
  }
  if (options.mode === "check") {
    host.print(`desk: v${release.version} is available (this is v${current}); run \`desk update\` to install it`);
    return 0;
  }

  const target = `${host.platform}-${options.arch ?? process.arch}`;
  mkdirSync(options.home, { recursive: true, mode: 0o700 });
  const folder = mkdtempSync(join(options.home, "update-"));
  try {
    const binary = await downloadChecked(release, target, folder, host.env, gh);
    checkItRuns(host, binary, release.version);
    replaceWith(host.execPath, previous);
    replaceWith(binary, host.execPath);
  } catch (err) {
    host.print(`desk: ${(err as Error).message}`);
    return 1;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  host.print(`desk: updated from v${current} to v${release.version}; the old binary is kept as ${previous}, and \`desk update --rollback\` puts it back (\`${previous} update --rollback\` if desk won't start)`);
  restartAfterSwap(host);
  return 0;
}
