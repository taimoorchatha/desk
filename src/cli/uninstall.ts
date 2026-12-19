// `desk uninstall` (docs/spec/hosted.md, VA2): undoes install.sh. It stops
// and removes the login service and this binary, and keeps the owner's data
// unless --data is given and `delete` typed. Every refusal comes while the
// binary is still here, so the owner can fix what stopped it and run it again.
import { existsSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { browsersFolder } from "../browser/install.ts";
import { defaultStoreRoot } from "../checkpoints/git.ts";
import { linkSocketPath } from "../http/link.ts";
import { runService, thisHost } from "../service/index.ts";

// A closed stdin answers "", which changes nothing.
function askOnStdin(question: string): string {
  return prompt(question) ?? "";
}

export async function runUninstall(options: { home: string; data: boolean; port: number }, host = thisHost(), ask = askOnStdin): Promise<number> {
  if (options.data) {
    // DESK_HOME can name any folder, so desk deletes only one that holds its
    // database, and never one that holds the owner's whole home.
    if (!existsSync(join(options.home, "desk.db"))) {
      host.print(`desk: nothing changed: ${options.home} has no desk.db, so it isn't desk's data folder`);
      return 1;
    }
    // Real paths, because on macOS's case-insensitive disk /users/me and
    // /System/Volumes/Data/Users/me name /Users/me too.
    const folder = realpathSync(options.home);
    const ownerHome = realpathSync(host.env.HOME || homedir());
    const holdsOwnerHome = folder === "/" || ownerHome === folder || ownerHome.startsWith(`${folder}/`);
    if (holdsOwnerHome) {
      host.print(`desk: nothing changed: ${options.home} holds your home folder, so desk won't delete it`);
      return 1;
    }
    const answer = ask(`This also deletes ${options.home}: every thread, setting and saved key. Type delete to go on:`);
    if (answer !== "delete") {
      host.print("desk: nothing changed. To keep your data, run desk uninstall without --data.");
      return 1;
    }
  }
  const code = await runService("uninstall", { port: options.port, json: false }, host);
  if (code !== 0) return code;
  if (options.data) {
    // The service has stopped, so a desk that still answers was started by hand, and would go on writing there.
    const deskRuns = await fetch("http://desk/", { unix: linkSocketPath(options.home), signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (deskRuns) {
      host.print(`desk: a desk you started by hand holds ${options.home}; stop it first, then run desk uninstall --data again`);
      return 1;
    }
  }
  // From a checkout desk runs as bun itself, which isn't desk's to remove.
  // `desk update` keeps the binary it replaced as desk.previous beside this
  // one, and a swap cut short leaves a .swapping copy there too.
  if (host.compiled) {
    rmSync(host.execPath, { force: true });
    host.print(`desk: removed ${host.execPath}`);
    for (const name of ["desk.previous", ".desk.swapping", ".desk.previous.swapping"]) {
      const path = join(dirname(host.execPath), name);
      if (!existsSync(path)) continue;
      rmSync(path, { force: true });
      host.print(`desk: removed ${path}`);
    }
  }
  // A cache desk made, so it goes with desk even when the data stays.
  if (existsSync(browsersFolder())) {
    rmSync(browsersFolder(), { recursive: true, force: true });
    host.print(`desk: removed the browser in ${browsersFolder()}`);
  }
  const snapshots = `rewind's snapshots stay in ${defaultStoreRoot()}, which every desk on this account shares`;
  const hasData = existsSync(options.home);
  if (!options.data && !hasData) {
    host.print(`desk: ${options.home} doesn't exist, so there was no data to keep; ${snapshots}.`);
    return 0;
  }
  if (!options.data) {
    host.print(`desk: kept your data in ${options.home}, and ${snapshots}. Delete those folders to remove them too.`);
    return 0;
  }
  rmSync(options.home, { recursive: true, force: true });
  host.print(`desk: deleted ${options.home}; ${snapshots}.`);
  return 0;
}
