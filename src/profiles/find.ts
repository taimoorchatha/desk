// Agent profiles (docs/spec/m5a.md, "Profiles"; issue #23): Claude Code's
// subagent files, `.claude/agents/**/*.md`, in the owner's home and in the
// chat's folder, plus desk's two built-ins. A model names one in start_chat
// and the new chat runs as it. Files are read when a chat starts one, never
// on the request path; the chat it starts stores what was read in full.
//
// Trust: the owner's home is the owner's own, so its profiles are usable,
// unless the file's real path is inside the chat's folder (~/.claude/agents
// linked into a dotfiles repo the chat works in): the chat's model can write
// it, so it counts as the folder's (m5a owner decisions 2 and 5). A
// folder's files can be written by anyone who touched the repository, so its
// profiles are usable only where the owner trusted that exact folder in
// trust.json and approved each file by its hash: otherwise a model could
// write a profile that becomes a trusted system prompt. An unusable one is
// only counted, never named, since its name and description are its text.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { config, userHome } from "../config.ts";
import { trustFilePath } from "../instructions/section.ts";
import { hiddenPaths, isHidden, isSecretEnvName } from "../sandbox/index.ts";
import { isInside } from "../tools/paths.ts";
import { readTrust } from "../trust/file.ts";
import { type Fields, parseFrontmatter } from "./frontmatter.ts";

export type ProfileSource = "desk" | "home" | "workspace";

// tools and disallowedTools are as the file wrote them, Claude Code's names
// or desk's; src/profiles/child.ts maps them. ignored: fields desk doesn't act on.
export type Profile = {
  name: string;
  description: string;
  source: ProfileSource;
  path: string;
  hash: string;
  prompt: string;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  effort?: string;
  permissionMode?: string;
  ignored: string[];
};

export type Skipped = { path: string; reason: string };
// unusable: a folder's profiles that the owner hasn't trusted and approved.
export type Found = { profiles: Profile[]; unusable: number; skipped: Skipped[] };

const AGENTS = join(".claude", "agents");
const MAX_FILE = 256 * 1024;
const MAX_PROFILES = 200;
// Entries walked per .claude/agents, so a folder of 20,000 files or a link
// to /usr can't hold desk's only thread for seconds.
const MAX_ENTRIES = 1000;
const MAX_DESCRIPTION = 1536;
// Letters, digits, `.`, `_` and `-`, with single spaces inside, not starting with `-`.
const NAME = /^(?!-)[A-Za-z0-9._-]+( [A-Za-z0-9._-]+)*$/;
// The fields that limit a chat.
const LIMITS = ["tools", "disallowedTools", "permissionMode"];
// Claude Code's fields that desk reads but doesn't act on (yet), so the child says so.
const IGNORED = ["maxTurns", "skills", "mcpServers", "hooks", "memory", "isolation", "background", "initialPrompt", "autoCompactWindow", "experimental", "omitClaudeMd"];

const EXPLORE_PROMPT =
  "You explore for the chat that started you: read, list and search files to answer its task, then report what you found, " +
  "naming each file and line you rely on. You have no tool that changes anything, so don't offer to.";

function builtIn(name: string, description: string, prompt: string, tools?: string[]): Profile {
  const hash = createHash("sha256").update(prompt).digest("hex");
  return { name, description, source: "desk", path: "(built into desk)", hash, prompt, tools, ignored: [] };
}

// general is start_chat without a profile: this chat's prompt and tools.
const BUILT_IN = [
  builtIn("general", "A chat like this one, with its tools, for any separate task.", ""),
  builtIn("explore", "Reads, lists and searches files to answer a question; changes nothing.", EXPLORE_PROMPT, ["read_file", "list_files", "search"]),
];

// Every profile a chat in `workspace` may name, the folder's over the home's
// over desk's, as Claude Code puts the project over the user.
export function findProfiles(workspace: string): Found {
  const skipped: Skipped[] = [];
  const homeRoot = join(userHome(), AGENTS);
  const folderRoot = join(workspace, AGENTS);
  const hidden = hiddenPaths();
  const home = readFolder(homeRoot, "home", { skipped, hidden });
  // A chat in the home folder itself finds the home's profiles only once.
  const isHomeAgain = realOrUndefined(folderRoot) === realOrUndefined(homeRoot);
  const inFolder = isHomeAgain ? [] : readFolder(folderRoot, "workspace", { skipped, hidden, workspace });
  const realWorkspace = realOrUndefined(workspace);
  const isWritableHere = (profile: Profile) => realWorkspace !== undefined && isInside(realWorkspace, profile.path);
  const ownersOnly = home.filter((profile) => !isWritableHere(profile));
  const homeInFolder = home.filter(isWritableHere).map((profile): Profile => ({ ...profile, source: "workspace" }));
  const folder = [...homeInFolder, ...inFolder];
  const usable = folder.filter(approvedHere(workspace));
  const byName = new Map<string, Profile>();
  for (const profile of [...BUILT_IN, ...ownersOnly, ...usable]) byName.set(profile.name, profile);
  const profiles = [...byName.values()].slice(0, MAX_PROFILES);
  for (const extra of [...byName.values()].slice(MAX_PROFILES)) skipped.push({ path: extra.path, reason: `past the ${MAX_PROFILES}-profile cap` });
  return { profiles, unusable: folder.length - usable.length, skipped };
}

// The owner's entry for this exact folder, never a folder above it, as the
// rest of trust.json reads. A broken trust.json trusts nothing.
function approvedHere(workspace: string): (profile: Profile) => boolean {
  const real = realOrUndefined(workspace);
  const entry = readTrust(trustFilePath(config.home)).trust.folders.find((each) => each.folder === real);
  if (!real || entry?.trusted !== true) return () => false;
  return (profile) => {
    const key = relative(real, profile.path);
    return Object.hasOwn(entry.files, key) && entry.files[key] === profile.hash;
  };
}

type Reading = { skipped: Skipped[]; hidden: string[]; workspace?: string };

// Sorted, so which of two same-named files wins never depends on the disk.
// A folder's .claude/agents (or .claude) that links out of the folder is
// skipped whole, as m5a's skills rule says: desk walks it in its own
// unsandboxed process, so a link could list any folder the sandbox hides.
function readFolder(root: string, source: ProfileSource, reading: Reading): Profile[] {
  const { skipped, hidden, workspace } = reading;
  const realRoot = realOrUndefined(root);
  if (!realRoot) return [];
  const realWorkspace = workspace === undefined ? undefined : realOrUndefined(workspace);
  const linksOut = workspace !== undefined && (!realWorkspace || !isInside(realWorkspace, realRoot));
  if (linksOut) {
    skipped.push({ path: root, reason: "links outside the folder, so desk read nothing under it" });
    return [];
  }
  if (isHidden(realRoot, hidden)) {
    skipped.push({ path: root, reason: "is hidden from chats, so desk read nothing under it" });
    return [];
  }
  const walk: Walk = { files: [], left: MAX_ENTRIES, cut: false };
  markdownFiles(realRoot, walk);
  if (walk.cut) skipped.push({ path: root, reason: `holds over ${MAX_ENTRIES} entries; desk read no further` });
  const profiles: Profile[] = [];
  const names = new Set<string>();
  for (const path of walk.files) {
    const read = readProfile(realRoot, path, source, hidden);
    if ("reason" in read) {
      skipped.push({ path, reason: read.reason });
      continue;
    }
    if (names.has(read.name)) {
      skipped.push({ path, reason: `another file here is also named "${read.name}"` });
      continue;
    }
    names.add(read.name);
    profiles.push(read);
  }
  return profiles;
}

type Walk = { files: string[]; left: number; cut: boolean };

// Recursive, as Claude Code scans. A linked folder isn't followed, so a link
// loop can't hang a start; a linked file is read, and checked where it lands.
function markdownFiles(dir: string, walk: Walk): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const sorted = entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of sorted) {
    if (walk.left === 0) {
      walk.cut = true;
      return;
    }
    walk.left -= 1;
    const path = join(dir, entry.name);
    // Only files and links to them: a FIFO or socket named x.md isn't a profile.
    const isFileOrLink = entry.isFile() || entry.isSymbolicLink();
    if (entry.isDirectory()) markdownFiles(path, walk);
    else if (isFileOrLink && entry.name.endsWith(".md")) walk.files.push(path);
  }
}

// A folder's file whose real path leaves its .claude/agents is skipped: a
// link could make any file of the machine a trusted prompt. Home is the
// owner's, but no file the sandbox hides from chats becomes a prompt.
function readProfile(root: string, path: string, source: ProfileSource, hidden: string[]): Profile | { reason: string } {
  const real = realOrUndefined(path);
  if (!real) return { reason: "can't be read" };
  if (source === "workspace" && !isInside(root, real)) return { reason: "links outside the folder's .claude/agents" };
  const isSecret = isHidden(real, hidden) || isSecretEnvName(basename(real));
  if (isSecret) return { reason: "hidden from chats" };
  let text: string | { reason: string };
  try {
    text = readSmall(real);
  } catch {
    return { reason: "can't be read" };
  }
  if (typeof text !== "string") return text;
  const { fields, body, parsed, unreadable } = parseFrontmatter(text);
  if (!parsed) return { reason: "its frontmatter doesn't parse" };
  // A limit read wrong would leave the chat less limited than the file says, so the file fails closed.
  const isModeList = Array.isArray(fields.get("permissionMode"));
  const unreadLimit = LIMITS.find((key) => unreadable.includes(key)) ?? (isModeList ? "permissionMode" : undefined);
  if (unreadLimit) return { reason: `desk can't read its ${unreadLimit}` };
  const name = one(fields, "name");
  const description = one(fields, "description");
  if (!name || !description) return { reason: "a profile needs a name and a description" };
  if (name.length > 64 || !NAME.test(name)) return { reason: "its name must be 1 to 64 letters, digits, '.', '_', '-' or single spaces" };
  const hash = createHash("sha256").update(text).digest("hex");
  const profile: Profile = { name, description: cleanDescription(description), source, path: real, hash, prompt: body.trim(), ignored: [] };
  const tools = list(fields, "tools");
  const disallowedTools = list(fields, "disallowedTools");
  if (tools) profile.tools = tools;
  if (disallowedTools) profile.disallowedTools = disallowedTools;
  const model = one(fields, "model");
  const effort = one(fields, "effort");
  const permissionMode = one(fields, "permissionMode");
  if (model) profile.model = model;
  if (effort) profile.effort = effort;
  if (permissionMode) profile.permissionMode = permissionMode;
  profile.ignored = IGNORED.filter((field) => fields.has(field));
  return profile;
}

// As readBounded in src/instructions/find.ts: one open and every check on it.
// Non-blocking, so a FIFO swapped in for a file can't hang desk's only thread;
// no-follow, so the path can't become a link after realpath checked it.
function readSmall(path: string): string | { reason: string } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { reason: "is not a file" };
    if (stat.size > MAX_FILE) return { reason: `is over ${MAX_FILE / 1024} KB` };
    // One byte more than the cap, so a file that grew since fstat still shows as too big.
    const bytes = Buffer.alloc(MAX_FILE + 1);
    let length = 0;
    while (length < bytes.length) {
      const got = readSync(fd, bytes, length, bytes.length - length, null);
      if (got === 0) break;
      length += got;
    }
    if (length > MAX_FILE) return { reason: `is over ${MAX_FILE / 1024} KB` };
    return bytes.subarray(0, length).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function realOrUndefined(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function one(fields: Fields, key: string): string | undefined {
  const value = fields.get(key);
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

// A list, or Claude Code's comma-separated string: `tools: Read, Grep`.
function list(fields: Fields, key: string): string[] | undefined {
  const value = fields.get(key);
  if (value === undefined || value === "") return undefined;
  const items = typeof value === "string" ? value.split(",") : value;
  return items.map((item) => item.trim()).filter((item) => item !== "");
}

// A description reaches the model, so it carries no control characters or angle brackets.
function cleanDescription(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_DESCRIPTION);
}

// What a model reads when it names a profile desk can't find: every usable
// one, the folder's count, and the files skipped with why, so a profile that
// doesn't show up says what is wrong with it. It is a tool result, so a
// home profile's description is fine here.
export function profileList(found: Found): string {
  const lines = found.profiles.map((profile) => `- ${profile.name} (${profile.source}): ${profile.description}`);
  const unusable =
    found.unusable > 0
      ? `\n${found.unusable} profile(s) in this chat's folder can't be used: the owner hasn't trusted this folder and approved each file in desk's trust.json.`
      : "";
  const skipped = found.skipped.map((skip) => `- ${skip.path}: ${skip.reason}`);
  const skippedText = skipped.length > 0 ? `\nFiles desk skipped:\n${skipped.join("\n")}` : "";
  return `The agent profiles this chat can name:\n${lines.join("\n")}${unusable}${skippedText}`;
}
