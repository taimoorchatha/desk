// Checks a folder named as a chat's workspace: by the owner for a new thread
// or a move, or by the model for a move it proposes. The answer is the
// folder's real path, which is what desk stores, or why it's refused.
// See docs/spec/workspace-change.md, "The folder check".
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { userHome } from "../config.ts";
import { protectedPaths, readablePaths, sharedFolders, workspaceProblem } from "../sandbox/index.ts";
import { expandHome, isInside, realish } from "../tools/paths.ts";

export type FolderCheck = { folder: string } | { problem: string };

// desk's own checkout, found as src/sandbox/index.ts finds it. A compiled desk
// runs from /$bunfs/ and has no checkout on disk; resolved, that would be /,
// which holds every folder.
export function checkoutOf(moduleDir: string): string[] {
  return moduleDir.startsWith("/$bunfs/") ? [] : [resolve(moduleDir, "../..")];
}

// C0 and C1 controls, direction marks and overrides, zero-width characters.
// A path is shown in the UI and on approval cards, and returned to the model,
// so it must stay on one line and read as what it is: a folder named U+202E
// followed by "hss." shows as ".ssh".
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
const UNSEEN_PROBLEM = "a folder path can't hold control or invisible characters";

// Folders the model may not move into, on top of the ones isOwnerOnly finds.
// The program folders are named here, not left to desk's PATH, because a desk
// started as a service gets a short PATH, without the ~/bin or
// /opt/homebrew/bin that the owner's shell searches before /usr/bin.
const PROGRAM_FOLDERS = ["/usr/local", "/opt/homebrew", "/Applications"];
const NAMED_IN_HOME = process.platform === "darwin" ? ["bin", "Library", "Applications"] : ["bin"];

// True for a folder the model may not move a chat into. A move makes the whole
// folder writable by commands, and in these a written file runs later with
// the owner's full rights, outside the sandbox: every dot-entry in home
// (~/.ssh, ~/.config, ~/.cargo), ~/Library, the folders programs are run from
// (desk's PATH, ~/bin, /usr/local, the Applications folders), the folders
// commands may only read, and desk's running checkout. The approval card isn't
// enough there, because the model writes the reason the owner reads. Each is
// matched as given and as its real path, so a ~/.ssh that links into a
// dotfiles repo counts at both ends, and a folder that holds one is refused
// like one inside.
function isOwnerOnly(real: string): boolean {
  const home = userHome();
  const dotEntries = readdirSync(home).filter((name) => name.startsWith("."));
  const inHome = [...dotEntries, ...NAMED_IN_HOME].map((name) => join(home, name));
  // A relative or empty PATH entry names no fixed folder.
  const onPath = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const folders = [...inHome, ...onPath, ...PROGRAM_FOLDERS, ...readablePaths(), ...checkoutOf(import.meta.dir)];
  const bothEnds = folders.flatMap((path) => [path, realish(path)]);
  return bothEnds.some((path) => isInside(path, real) || isInside(real, path));
}

// True for a folder the model may not move a chat into because the sandbox
// hides it from commands: a shared folder (sharedFolders), a folder in or
// holding one, or another chat's desk-* temp folder (docs/security/audit.md
// B-4). The one exception is a plain folder inside tmpdir(): the sandbox binds
// a workspace there back on purpose, and desk's tests and benches work there.
// A chat's temp folder is told by its name, not by listing tmpdir(), which on
// a busy machine holds hundreds of thousands of entries.
function isShared(real: string): boolean {
  const temp = realish(tmpdir());
  const shared = sharedFolders();
  const holdsShared = shared.some((path) => isInside(real, path));
  const inShared = shared.some((path) => isInside(path, real));
  const inTemp = isInside(temp, real);
  const inChatTemp = inTemp && relative(temp, real).startsWith("desk-");
  return holdsShared || inChatTemp || (inShared && !inTemp);
}

// A relative path is taken from `base`, the chat's current folder; without
// one (a new thread) it is refused. forModel adds isOwnerOnly's refusals.
export function checkFolder(input: string, base?: string, opts: { forModel?: boolean } = {}): FolderCheck {
  if (UNSEEN.test(input)) return { problem: UNSEEN_PROBLEM };
  const expanded = expandHome(input);
  const needsBase = !isAbsolute(expanded) && base === undefined;
  if (needsBase) return { problem: `workspace must be an absolute path, got "${input}"` };
  const path = resolve(base ?? "/", expanded);
  const isFolder = existsSync(path) && statSync(path).isDirectory();
  if (!isFolder) return { problem: `${path} is not an existing folder` };

  // Everything from here on, and what desk stores, is the real path. A
  // link's target can hold what the typed path didn't, so it's checked again.
  const real = realpathSync(path);
  if (UNSEEN.test(real)) return { problem: UNSEEN_PROBLEM };
  const problem = workspaceProblem(real);
  if (problem) return { problem };
  const isInGit = real.split(sep).some((part) => part.toLowerCase() === ".git");
  if (isInGit) return { problem: `${real} is inside a git folder's internals; pick the project folder` };
  // By location only. isProtected also matches file names (.env*, a stray
  // HEAD), and a folder named head or .env is written in like any other.
  const isInProtected = protectedPaths().some((path) => isInside(path, real));
  if (isInProtected) return { problem: `${real} is protected by desk, so nothing in it could be written` };
  if (opts.forModel && isOwnerOnly(real)) {
    return { problem: `${real} holds settings or programs that run outside desk's sandbox, so only the owner can move this chat there, from the chat header.` };
  }
  if (opts.forModel && isShared(real)) {
    return { problem: `${real} is shared with other programs or chats (temp files, sockets, disks), so only the owner can move this chat there, from the chat header.` };
  }
  return { folder: real };
}
