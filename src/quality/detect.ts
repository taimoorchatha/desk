// Which command checks apply to a workspace, from its root file names and
// the binaries found. Detection runs nothing, and reads no check config from
// the workspace: definitions come from desk and the owner only.
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { delimiter, join, relative } from "node:path";
import { userHome } from "../config.ts";
import { readablePaths } from "../sandbox/index.ts";
import { isInside, realish } from "../tools/paths.ts";
import type { CheckDefinition } from "./definitions.ts";

export type Detection =
  | { id: string; state: "found"; found: string }
  | { id: string; state: "missing"; reason: string }
  | { id: string; state: "unreadable"; binary: string; fix: string };

// The project's own binaries first, then PATH.
const LOCAL_BINARIES = ["node_modules/.bin", ".venv/bin"];

function markerPattern(marker: string): RegExp {
  const escaped = marker.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replaceAll("*", ".*")}$`);
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function findBinary(name: string, folders: string[]): string | undefined {
  return folders.map((folder) => join(folder, name)).find(isExecutable);
}

// The sandbox lets a check read the workspace and, in home, only the
// toolchain folders and DESK_READABLE; outside home, all but desk's hidden paths.
function isSandboxReadable(workspace: string, file: string): boolean {
  const homes = [userHome(), realish(userHome())];
  const readable = [workspace, realish(workspace), ...readablePaths()];
  const ends = [file, realish(file)];
  const isReadable = (end: string) => !homes.some((home) => isInside(home, end)) || readable.some((root) => isInside(root, end));
  return ends.every(isReadable);
}

function detect(workspace: string, names: string[], id: string, definition: CheckDefinition, path: string): Detection {
  const markers = definition.applies?.markers ?? [];
  const binary = definition.applies?.binary ?? definition.argv[0]!;
  const hasMarker = markers.some((marker) => names.some((name) => markerPattern(marker).test(name)));
  if (markers.length > 0 && !hasMarker) return { id, state: "missing", reason: `no ${markers.join(" or ")} in the workspace` };
  const local = LOCAL_BINARIES.map((folder) => join(workspace, folder));
  const folders = definition.applies?.local ? local : [...local, ...path.split(delimiter).filter(Boolean)];
  const file = findBinary(binary, folders);
  const where = definition.applies?.local ? "the workspace" : "the workspace or on PATH";
  if (!file) return { id, state: "missing", reason: `${binary} isn't installed in ${where}` };
  if (!isSandboxReadable(workspace, file)) {
    const fix = `found ${file}, but outside the sandbox's readable folders; add it to DESK_READABLE`;
    return { id, state: "unreadable", binary: file, fix };
  }
  const found = isInside(workspace, file) ? relative(workspace, file) : file;
  return { id, state: "found", found };
}

export function detectChecks(workspace: string, definitions: Record<string, CheckDefinition>, path = process.env.PATH ?? ""): Detection[] {
  const names = readdirSync(workspace);
  return Object.entries(definitions).map(([id, definition]) => detect(workspace, names, id, definition, path));
}
