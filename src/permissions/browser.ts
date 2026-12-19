// What the rules read from the agent's browser calls (docs/spec/browser.md,
// GR-B4): the page a call opens and the files it sends.
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyHost } from "../browser/urls.ts";
import { OutsideWorkspaceError, realish } from "../tools/paths.ts";

export function workspacePath(path: string, workspace: string): string {
  const given = resolve(workspace, path);
  try {
    return relative(realish(workspace), realish(given)) || ".";
  } catch (err) {
    // A symlink loop: the tool refuses that path anyway.
    if (!(err instanceof OutsideWorkspaceError)) throw err;
    return relative(workspace, given) || ".";
  }
}

function parsedUrl(raw: unknown): URL | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

// "" for a page no rule can name: back, forward, an unreadable address. The
// tool refuses what it can't open.
export function pageOf(raw: unknown, workspace: string): string {
  const url = parsedUrl(raw);
  if (url === undefined) return "";
  if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
  if (url.protocol !== "file:") return "";
  try {
    return workspacePath(fileURLToPath(url), workspace);
  } catch (err) {
    // fileURLToPath refuses a file: URL that names another host.
    if (err instanceof TypeError) return "";
    throw err;
  }
}

// Sorted, so the card lists them the same way in any order.
export function uploadPathsOf(paths: unknown, workspace: string): string[] {
  const given = Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string") : [];
  return given.map((path) => workspacePath(path, workspace)).sort();
}

// browser_navigate opens a page, and so does browser_tabs when it carries a
// url (action "new"), so both are read as one: by the page they name.
export function opensPage(tool: string, rawUrl: unknown): boolean {
  return tool === "browser_navigate" || (tool === "browser_tabs" && typeof rawUrl === "string");
}

// A page needs the network the chat's commands ask for, unless the tool
// refuses it anyway (a private address) or desk's own switch opens it (a
// loopback port the owner listed, with the network on or off on macOS; on
// Linux that works only with the network on, docs/spec/browser.md, question 8).
export function needsNetwork(tool: string, rawUrl: unknown): boolean {
  const url = parsedUrl(rawUrl);
  if (!opensPage(tool, rawUrl) || url === undefined) return false;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const kind = classifyHost(url.hostname);
  return kind === "public" || (kind === "loopback" && process.platform === "linux");
}
