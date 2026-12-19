// What the rules read from the agent's browser calls (docs/spec/browser.md,
// GR-B4): the page a call opens and the files it sends.
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

// Sorted, so "Always" on a card allows these files in any order.
export function uploadsOf(paths: unknown, workspace: string): string {
  const given = Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string") : [];
  return given.map((path) => workspacePath(path, workspace)).sort().join("\n");
}

// A browser opens a web page only through browser_navigate, and the page
// needs the network the chat's commands ask for.
export function opensWebPage(tool: string, rawUrl: unknown): boolean {
  if (tool !== "browser_navigate") return false;
  const protocol = parsedUrl(rawUrl)?.protocol;
  return protocol === "http:" || protocol === "https:";
}

