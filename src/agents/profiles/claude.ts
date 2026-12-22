import { type Dirent, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { userHome } from "../../config.ts";
import { isInside } from "../../tools/paths.ts";
import { commandFromInput, findOnPath, isExecutableFile, type AgentProfile } from "../profile.ts";

// Claude Code's own program, in the layouts its installers leave: a file
// named claude, the native installer's claude/versions/<number>, npm's
// claude-code/bin/claude.exe (the native program, since 2.1.113), or npm's
// claude-code/cli.js before that. Anything else is a tool manager's shared
// launcher, which picks the tool by the name it was run as, so it won't run
// as CLAUDE_CODE_EXECUTABLE (issue #103).
function isClaudeCode(real: string): boolean {
  const name = basename(real);
  const folder = basename(dirname(real));
  const isNative = folder === "versions" && basename(dirname(dirname(real))) === "claude";
  const isNpmNative = name === "claude.exe" && folder === "bin" && basename(dirname(dirname(real))) === "claude-code";
  const isNpm = folder === "claude-code" && name === "cli.js";
  return name === "claude" || isNative || isNpmNative || isNpm;
}

// The walk below runs on desk's event loop, and state() asks for claude on
// every turn, model list and Settings visit. It takes about 45 ms on a tool
// manager's folder holding a few tools and about 130 ms once it reaches
// MAX_FOLDERS, so each folder's answer is remembered for a minute: a claude
// installed there is seen within that time, and one removed at once.
const REMEMBER_MS = 60_000;
const walked = new Map<string, { program: string | undefined; at: number }>();

// The owner's claude as a real path, or undefined when desk finds none it
// can run, so Claude Agent shows claude as not found rather than passing a
// launcher that can't work.
function ownClaude(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const onPath = findOnPath("claude", env.PATH);
  if (!onPath) return undefined;
  const real = realpathSync(onPath);
  if (isClaudeCode(real)) return real;
  const root = dirname(dirname(onPath));
  const remembered = walked.get(root);
  const isFresh = remembered !== undefined && Date.now() - remembered.at < REMEMBER_MS;
  const isStillThere = remembered?.program === undefined || isExecutableFile(remembered.program);
  if (isFresh && isStillThere) return remembered.program;
  const program = installedBesideLauncher(root);
  walked.set(root, { program, at: Date.now() });
  return program;
}

// Bounds on the walk: deep enough for volta's
// tools/image/packages/@anthropic-ai/claude-code/bin, and a cap on the
// folders read, so a big folder above the launcher can't stall desk.
const MAX_DEPTH = 6;
const MAX_FOLDERS = 2000;

// A tool manager keeps its launcher's links in a folder (~/.volta/bin,
// mise's shims) beside the tools it installed, so Claude Code's own program
// is found by walking the folder above, as Kiro's profile swaps its shim for
// the program beside it. Never home, a folder that holds home, or ~/.claude,
// whose credentials desk never touches. The newest install wins. Exported
// for its test, which can't put a launcher in a top-level folder.
export function installedBesideLauncher(root: string): string | undefined {
  const home = userHome();
  const isOffLimits = isInside(root, home) || isInside(join(home, ".claude"), root);
  if (isOffLimits) return undefined;
  const programs: string[] = [];
  const folders = [{ path: root, depth: 0 }];
  for (let visited = 0; folders.length > 0 && visited < MAX_FOLDERS; visited++) {
    const { path, depth } = folders.shift()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = join(path, entry.name);
      // Linked folders aren't followed, so the walk can't loop or leave the root.
      if (entry.isDirectory()) {
        const isSkipped = depth === MAX_DEPTH || entry.name === "node_modules" || entry.name.startsWith(".");
        if (!isSkipped) folders.push({ path: child, depth: depth + 1 });
        continue;
      }
      if (entry.name !== "claude") continue;
      let real: string;
      try {
        real = realpathSync(child);
      } catch {
        continue;
      }
      if (isClaudeCode(real) && isExecutableFile(real)) programs.push(real);
    }
  }
  programs.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return programs[0];
}

export const claudeAgent: AgentProfile = {
  id: "claude-code",
  name: "Claude Agent",
  // The ACP organisation's adapter, built on Anthropic's Claude Agent SDK.
  program: ["claude-agent-acp"],
  argv: (found) => [found.program],
  // The adapter runs the owner's own claude, signed in with their own account.
  alsoRuns: { name: "claude", find: ownClaude },
  env: (found): Record<string, string> => (found.alsoRuns ? { CLAUDE_CODE_EXECUTABLE: found.alsoRuns } : {}),
  readable: [".claude", ".claude.json"],
  // A first guess; the real test finds the exact list. settings.json, skills,
  // agents, hooks and CLAUDE.md stay read-only. So do shell-snapshots, which
  // the owner's own Claude Code sources before every command, and projects,
  // which holds every project's memory and transcripts: writing either would
  // reach the owner's unsandboxed sessions. If the adapter can't run without
  // them, it gets its own config folder instead, never these.
  // statsig is the feature-flag cache the owner's own Claude Code reads.
  writable: [".claude/todos"],
  // "default" asks before edits and commands.
  askingMode: { modeId: "default" },
  commandOf: commandFromInput,
  version: (found) => [found.alsoRuns ?? "claude", "--version"],
  minVersion: "2.1.327",
  status: (found) => [found.alsoRuns ?? "claude", "auth", "status", "--json"],
  checkName: "claude",
  signIn: "Run `claude` in a terminal, then `/login`.",
  // Anthropic's terms don't let an app offer Claude sign-in to other people.
  personalOnly: true,
};
