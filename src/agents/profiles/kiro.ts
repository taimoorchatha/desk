import { closeSync, constants, fstatSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { userHome } from "../../config.ts";
import { commandFromInput, type AgentProfile } from "../profile.ts";

// Kiro leases a session to a process by pid. Each bwrap sandbox restarts pids
// from 1, so a dead desk process's pid can belong to another program again
// and Kiro refuses to load the session (issue #52). A lease desk took is
// removed; one another program took is left alone.
function removeOwnLease(sessionId: string) {
  const isSafeName = /^[\w-]+$/.test(sessionId);
  if (!isSafeName) return;
  const lease = join(userHome(), ".kiro", "session-leases", `${sessionId}.lease`);
  const text = readSmallRegularFile(lease);
  if (text === undefined) return;
  try {
    const holder = JSON.parse(text) as { clientName?: unknown };
    if (holder.clientName === "desk") unlinkSync(lease);
  } catch {
    // Not a lease we can read: Kiro decides then.
  }
}

// The folder is writable from inside Kiro's sandbox, so a file there may be
// planted: a link, or a FIFO that would block desk's whole process forever.
// O_NONBLOCK makes the open of a FIFO return, and fstat tells it apart.
function readSmallRegularFile(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    const isLease = stat.isFile() && stat.size <= 4096;
    return isLease ? readFileSync(fd, "utf8") : undefined;
  } finally {
    closeSync(fd);
  }
}

export const kiro: AgentProfile = {
  id: "kiro",
  name: "Kiro",
  program: ["kiro-cli"],
  pathEnv: "DESK_KIRO_CLI",
  // The toolbox's kiro-cli is `<version>/sandbox/kiro-cli`, which runs Kiro
  // under its own sandbox. desk's sandbox confines `<version>/kiro-cli`.
  unshim: (path) => (basename(dirname(path)) === "sandbox" ? join(dirname(dirname(path)), "kiro-cli") : path),
  // Untrusted: Kiro asks before writes and commands. Reads don't ask.
  argv: (found) => [found.program, "acp", "--agent-engine=v3", "--workspace-trust=untrusted"],
  env: () => ({}),
  // Kiro's v3 engine refuses `acp --agent`; a client picks the agent, a mode
  // to Kiro, on session/new, and that pick wins over chat.defaultAgent [K1, K4].
  namedAgentParams: (named) => ({ _meta: { kiro: { modeId: named } } }),
  readable: [".kiro"],
  // The rest of ~/.kiro (agents, hooks, steering, skills, settings) stays
  // read-only, so a chat can't change what later Kiro sessions run. With all
  // of it read-only Kiro stalled 15 s at start (issue #52).
  // Its shell folder holds the scripts the owner's .bashrc sources.
  readOnly: [".local/share/kiro-cli/shell"],
  writable: [
    ".local/share/kiro-cli",
    ...["sessions", "session-index", "session-leases", "logs", "enterprise-management", "cloud-cache", "identities"].map(
      (name) => `.kiro/${name}`,
    ),
  ],
  commandOf: commandFromInput,
  beforeLoad: removeOwnLease,
  version: (found) => [found.program, "--version"],
  minVersion: "3.9.0",
  status: (found) => [found.program, "whoami", "--format", "json"],
  signIn: "Run `kiro-cli login` in a terminal.",
};
