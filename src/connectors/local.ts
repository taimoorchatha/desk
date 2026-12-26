// Local MCP servers (docs/spec/connectors.md, decision 8, package CNJ; audit
// row CN-5): each a program the owner named, run inside desk's sandbox with a
// folder of its own, no chat's folder, and the network only when the owner
// turned it on for that server. One process per server, shared by every chat
// and started at its first use. It stops after idleMinutes without a call, at
// most maxLocal run at once, and a crash fails the call it broke; the next
// call starts it again.
import { realpathSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { userHome } from "../config.ts";
import { defaultPolicy, sandboxedSpawn, sharedFolders, threadTempDir } from "../sandbox/index.ts";
import { isInside, realish } from "../tools/paths.ts";
import { allowedEnv } from "../tools/run-command.ts";
import type { SandboxPolicy } from "../types.ts";
import { createMcpClient, type McpClient } from "./mcp/client.ts";
import { createStdioTransport } from "./mcp/stdio.ts";

const PIPE_WAIT_MS = 200;
const LAST_LINE_CHARS = 500;

// A local server as settings.json holds it.
export type LocalServer = { id: string; name: string; command: string[]; env?: Record<string, string> };
// What the owner loosened for one server in permissions.json.
export type Loosened = { network?: boolean; readable?: string[] };

type LocalOpts = {
  limits(): { maxLocal: number; idleMinutes: number };
  loosened(id: string): Loosened;
  secretEnv(id: string): Record<string, string>; // its own secrets from credentials.json, no other's
};

type Running = {
  client: McpClient;
  stop(): void;
  busy: number; // calls in flight
  lastUsed: number; // a count of uses, not a time: two calls can end in the same millisecond
  idleTimer?: ReturnType<typeof setTimeout>;
  ended?: string; // why it exited, once it has
};

// defaultPolicy around the server's own folder, $TMPDIR/desk-connector-<id>,
// plus the program's folder and the owner's readable list. The hidden paths
// (DESK_HOME, every ~/.desk*) still win over every folder added here.
export function localPolicy(id: string, program: string, loosened: Loosened): SandboxPolicy {
  const folder = threadTempDir(`connector-${id}`);
  const policy = defaultPolicy(folder, folder, loosened.network === true);
  const home = userHome();
  const programFolder = dirname(realpathSync(program));
  const owners = (loosened.readable ?? []).map((path) => (path.startsWith("~/") ? join(home, path.slice(2)) : path));
  // The readable allow comes after the home and shared-folder denies, so a
  // folder that is or holds one of them would reopen all of home or every
  // chat's temp folder. Only the owner can open such a folder.
  const opensTooMuch = [home, ...sharedFolders()].some((path) => isInside(programFolder, realish(path)));
  const ownerOpenedIt = owners.some((path) => isInside(realish(path), programFolder));
  if (opensTooMuch && !ownerOpenedIt) {
    throw new Error(`${program} sits in ${programFolder}, which is or holds your home or a shared temp folder, so desk won't let the server read that folder. Move it into a folder of its own, or add its folder to this server's readable list.`);
  }
  const added = [...(opensTooMuch ? [] : [programFolder]), ...owners].flatMap((path) => [path, realish(path)]);
  const granted = owners.flatMap((path) => [path, realish(path)]);
  return { ...policy, readable: [...new Set([...policy.readable, ...added])], granted: [...new Set([...(policy.granted ?? []), ...granted])] };
}

export function createLocalServers(opts: LocalOpts) {
  const servers = new Map<string, Running>();
  let uses = 0;

  function stopServer(id: string, running: Running): void {
    if (servers.get(id) === running) servers.delete(id);
    clearTimeout(running.idleTimer);
    running.stop();
  }

  // With maxLocal running, a start stops the idle server used longest ago.
  function makeRoom(): void {
    const { maxLocal } = opts.limits();
    while (servers.size >= maxLocal) {
      const idle = [...servers.entries()].filter(([, running]) => running.busy === 0);
      const oldest = idle.sort(([, a], [, b]) => a.lastUsed - b.lastUsed)[0];
      if (!oldest) throw new Error(`desk is at its limit of local servers (${maxLocal}), each busy with a call. Try again when one finishes.`);
      stopServer(...oldest);
    }
  }

  function start(server: LocalServer): Running {
    // desk's few allowed variables and the server's own, so no model key or other connector's secret.
    const plainEnv = { ...allowedEnv(), ...server.env };
    // Bun.which resolves a relative PATH entry or command against desk's
    // working directory, which a chat may write, so neither is searched.
    const name = server.command[0] ?? "";
    const searchPath = (plainEnv.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
    const isRelativePath = name.includes("/") && !isAbsolute(name);
    const program = isRelativePath ? null : Bun.which(name, { PATH: searchPath });
    if (!program) throw new Error(`${name} wasn't found. Install it first and give its path.`);
    const policy = localPolicy(server.id, program, opts.loosened(server.id));
    const env = { ...plainEnv, TMPDIR: policy.workspace, ...opts.secretEnv(server.id) };
    makeRoom();
    const stopper = new AbortController();
    const argv = [program, ...server.command.slice(1)];
    const child = sandboxedSpawn(argv, policy, { cwd: policy.workspace, env, signal: stopper.signal, stdin: "pipe" });
    const transport = createStdioTransport({ stdin: child.stdin!, stdout: child.stdout!, stderr: child.stderr! }, () => stopper.abort());
    const running: Running = { client: createMcpClient(transport), stop: () => stopper.abort(), busy: 0, lastUsed: ++uses };
    servers.set(server.id, running);

    // The reason is set before the client closes, so a call it fails reports the exit.
    const ended = (why: string) => {
      if (running.ended) return;
      running.ended = why;
      stopServer(server.id, running);
      void running.client.close();
    };
    child.once("error", (error) => ended(`${server.name} couldn't start: ${error.message}`));
    child.once("exit", async (code, signal) => {
      // A child the server detached can hold the pipes open: give stderr a moment, then let go.
      await Promise.race([new Promise((closed) => child.once("close", closed)), Bun.sleep(PIPE_WAIT_MS)]);
      child.stdout!.destroy();
      child.stderr!.destroy();
      ended(exitWords(server.name, code, signal, transport.stderrTail()));
    });
    return running;
  }

  async function use<T>(server: LocalServer, work: (client: McpClient) => Promise<T>): Promise<T> {
    const running = servers.get(server.id) ?? start(server);
    running.busy++;
    clearTimeout(running.idleTimer);
    try {
      return await work(running.client);
    } catch (error) {
      throw running.ended ? new Error(running.ended) : error;
    } finally {
      running.busy--;
      running.lastUsed = ++uses;
      const isIdle = running.busy === 0 && !running.ended;
      if (isIdle) running.idleTimer = setTimeout(() => stopServer(server.id, running), opts.limits().idleMinutes * 60_000);
    }
  }

  // The client for one server, started on first use. Pass the server as
  // settings hold it now; stop it after its command or env changes.
  function client(server: LocalServer): Pick<McpClient, "connect" | "listTools" | "callTool"> {
    return {
      connect: () => use(server, (c) => c.connect()),
      listTools: () => use(server, (c) => c.listTools()),
      callTool: (name, args, options) => use(server, (c) => c.callTool(name, args, options)),
    };
  }

  function stop(id: string): void {
    const running = servers.get(id);
    if (running) stopServer(id, running);
  }

  function stopAll(): void {
    for (const [id, running] of [...servers.entries()]) stopServer(id, running);
  }

  return { client, stop, stopAll, isRunning: (id: string) => servers.has(id) };
}

function exitWords(name: string, code: number | null, signal: NodeJS.Signals | null, stderr: string): string {
  const how = code === null ? `signal ${signal}` : `code ${code}`;
  const lastLine = stderr.trim().split("\n").at(-1)?.slice(0, LAST_LINE_CHARS);
  return lastLine ? `${name} exited (${how}): ${lastLine}` : `${name} exited (${how})`;
}
