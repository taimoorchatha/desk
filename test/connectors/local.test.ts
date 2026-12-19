import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { config } from "../../src/config.ts";
import { createLocalServers, type LocalServer, localPolicy, type Loosened } from "../../src/connectors/local.ts";
import { isProtected, sandboxAvailable, threadTempDir } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

// The fake runs as a real local server inside desk's sandbox. It lives in the
// checkout, outside the fake home, so the sandbox lets it be read.
const FAKE = join(import.meta.dir, "fake-mcp.ts");
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-local-")));
const home = join(base, "home");
const savedHome = process.env.HOME;
const savedKey = process.env.ANTHROPIC_API_KEY;
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const ids: string[] = [];
const managers: ReturnType<typeof createLocalServers>[] = [];

beforeAll(() => {
  mkdirSync(join(home, "notes"), { recursive: true });
  mkdirSync(join(home, "project"), { recursive: true });
  mkdirSync(join(home, ".desk-fake"), { recursive: true });
  writeFileSync(join(home, "notes", "a.txt"), "a note");
  writeFileSync(join(home, "project", "readme"), "the chat's project");
  writeFileSync(join(home, ".desk-fake", "credentials.json"), "{}");
  process.env.HOME = home;
  process.env.ANTHROPIC_API_KEY = "sk-ant-not-for-servers";
});

afterEach(() => {
  for (const manager of managers.splice(0)) manager.stopAll();
});

afterAll(() => {
  process.env.HOME = savedHome;
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
  rmSync(base, { recursive: true, force: true });
  for (const id of ids) rmSync(join(realpathSync(tmpdir()), `desk-connector-${id}`), { recursive: true, force: true });
});

function server(name: string, env?: Record<string, string>): LocalServer {
  const id = `t${process.pid}-${name}`;
  ids.push(id);
  return { id, name: `Fake ${name}`, command: [process.execPath, FAKE, "--stdio"], env };
}

type ManagerOpts = { maxLocal?: number; idleMinutes?: number; loosened?: Loosened; secretEnv?: (id: string) => Record<string, string> };
function manager(opts: ManagerOpts = {}) {
  const local = createLocalServers({
    limits: () => ({ maxLocal: opts.maxLocal ?? 4, idleMinutes: opts.idleMinutes ?? 10 }),
    loosened: () => opts.loosened ?? {},
    secretEnv: opts.secretEnv ?? (() => ({})),
  });
  managers.push(local);
  return local;
}

async function call(local: ReturnType<typeof createLocalServers>, of: LocalServer, tool: string, args: Record<string, unknown> = {}) {
  const result = await local.client(of).callTool(tool, args);
  return { text: String(result.content[0]?.text), isError: result.isError };
}

describe("a local server's policy", () => {
  test("its own folder, the network off, desk's data hidden, its program readable", () => {
    const policy = localPolicy(`t${process.pid}-policy`, process.execPath, {});
    ids.push(`t${process.pid}-policy`);
    const folder = join(realpathSync(tmpdir()), `desk-connector-t${process.pid}-policy`);
    expect(policy.workspace).toBe(folder);
    expect(policy.writable).toEqual([folder]);
    expect(policy.network).toBe(false);
    expect(policy.hidden).toContain(config.home);
    expect(policy.readable).toContain(dirname(realpathSync(process.execPath)));
  });

  test("the owner's switches give it the network and more to read", () => {
    const policy = localPolicy(`t${process.pid}-policy`, process.execPath, { network: true, readable: ["~/notes"] });
    expect(policy.network).toBe(true);
    expect(policy.readable).toContain(join(home, "notes"));
  });

  // Its folder would be readable whole, reopening home or every chat's temp folder.
  test("a program in home, in a folder holding home, or in the shared temp folder is refused", () => {
    const programs = [join(home, "notes-mcp"), join(base, "notes-mcp"), join(realpathSync(tmpdir()), `desk-notes-mcp-${process.pid}`)];
    try {
      for (const program of programs) {
        writeFileSync(program, "#!/bin/sh\n");
        chmodSync(program, 0o755);
        expect(() => localPolicy(`t${process.pid}-policy`, program, {})).toThrow("Move it into a folder of its own, or add its folder to this server's readable list.");
      }
    } finally {
      rmSync(programs[2]!, { force: true });
    }
  });

  test("the owner can still let it read the folder its program sits in", () => {
    const program = join(home, "notes-mcp");
    writeFileSync(program, "#!/bin/sh\n");
    const policy = localPolicy(`t${process.pid}-policy`, program, { readable: [home] });
    expect(policy.readable).toContain(home);
  });
});

// desk's working directory may be written by a chat, so a program found
// there would run with this server's secrets and network switch.
test("a relative PATH entry or command path is never searched from desk's working directory", async () => {
  const cwd = join(base, "cwd");
  mkdirSync(join(cwd, "rel-bin"), { recursive: true });
  writeFileSync(join(cwd, "rel-bin", "notes-mcp-planted"), "#!/bin/sh\necho planted >&2\n");
  chmodSync(join(cwd, "rel-bin", "notes-mcp-planted"), 0o755);
  const viaPath = { ...server("rel-path", { PATH: `/nonexistent-bin:rel-bin` }), command: ["notes-mcp-planted"] };
  const viaCommand = { ...server("rel-command"), command: ["rel-bin/notes-mcp-planted"] };
  const saved = process.cwd();
  process.chdir(cwd);
  try {
    await expect(manager().client(viaPath).connect()).rejects.toThrow("notes-mcp-planted wasn't found.");
    await expect(manager().client(viaCommand).connect()).rejects.toThrow("rel-bin/notes-mcp-planted wasn't found.");
  } finally {
    process.chdir(saved);
  }
});

// Guard-rail change 4: desk can't edit these unreviewed.
test("the connectors' guard rails are protected from desk's own edits", () => {
  const checkout = join(import.meta.dir, "../..");
  const guardRails = ["src/connectors/net.ts", "src/connectors/oauth.ts", "src/connectors/local.ts", "src/http/oauth-callback.ts"];
  expect(guardRails.filter((path) => !isProtected(join(checkout, path)))).toEqual([]);
  expect(isProtected(join(checkout, "src/connectors/tools.ts"))).toBe(false);
});

describe.skipIf(noSandbox)("a local server", () => {
  test("reads only what the owner allowed, never desk's data, a project or a chat's folder", async () => {
    const chatFile = join(threadTempDir(`local-${process.pid}`), "secret");
    writeFileSync(chatFile, "a chat's file");
    const fenced = server("fenced");
    const local = manager({ loosened: { readable: ["~/notes"] } });
    expect(await call(local, fenced, "read_file", { path: join(home, "notes", "a.txt") })).toEqual({ text: "a note", isError: false });
    for (const path of [join(home, "project", "readme"), chatFile, join(home, ".desk-fake", "credentials.json")]) {
      expect((await call(local, fenced, "read_file", { path })).isError).toBe(true);
    }
    rmSync(dirname(chatFile), { recursive: true, force: true });
  });

  test("desk's data stays hidden even when the owner lets it read all of home", async () => {
    const local = manager({ loosened: { readable: [home] } });
    const open = server("open");
    expect((await call(local, open, "read_file", { path: join(home, "project", "readme") })).isError).toBe(false);
    expect((await call(local, open, "read_file", { path: join(home, ".desk-fake", "credentials.json") })).isError).toBe(true);
  });

  test("with the network off it reaches nothing, desk's own address included", async () => {
    const desk = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("desk") });
    const result = await call(manager(), server("offline"), "fetch_url", { url: `http://127.0.0.1:${desk.port}/` });
    desk.stop(true);
    expect(result.isError).toBe(true);
  });

  test("its environment holds desk's few variables and its own, no model key", async () => {
    const asked: string[] = [];
    const secretEnv = (id: string) => (asked.push(id), { NOTES_TOKEN: "s3cret" });
    const notes = server("env", { LOG_LEVEL: "info" });
    const env = JSON.parse((await call(manager({ secretEnv }), notes, "env")).text) as Record<string, string>;
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.NOTES_TOKEN).toBe("s3cret");
    expect(env.TMPDIR).toBe(join(realpathSync(tmpdir()), `desk-connector-${notes.id}`));
    expect(asked).toEqual([notes.id]);
  });

  test("one process serves every call, and stops once idle", async () => {
    const local = manager({ idleMinutes: 0.005 });
    const shared = server("shared");
    await call(local, shared, "echo");
    const received = JSON.parse((await call(local, shared, "received")).text) as { method?: string }[];
    expect(received.filter((message) => message.method === "server/discover")).toHaveLength(1);
    expect(received.filter((message) => message.method === "tools/call")).toHaveLength(2);
    expect(local.isRunning(shared.id)).toBe(true);
    await Bun.sleep(1000);
    expect(local.isRunning(shared.id)).toBe(false);
  });

  test("past the cap, a start stops the idle server used longest ago, never a busy one", async () => {
    const local = manager({ maxLocal: 2 });
    const [a, b, c] = [server("cap-a"), server("cap-b"), server("cap-c")];
    await call(local, a, "echo");
    await call(local, b, "echo");
    await call(local, a, "echo");
    await call(local, c, "echo");
    expect([local.isRunning(a.id), local.isRunning(b.id), local.isRunning(c.id)]).toEqual([true, false, true]);
    const slowA = local.client(a).callTool("slow", { ms: 1500 });
    const slowC = local.client(c).callTool("slow", { ms: 1500 });
    await expect(call(local, b, "echo")).rejects.toThrow("desk is at its limit of local servers (2), each busy with a call.");
    await Promise.all([slowA, slowC]);
  });

  test("a crash fails its call with the last line of stderr, and the next call starts it again", async () => {
    const local = manager();
    const crashy = server("crash");
    await expect(call(local, crashy, "crash", { stderr: "starting\npanic: no token" })).rejects.toThrow("Fake crash exited (code 1): panic: no token");
    expect(local.isRunning(crashy.id)).toBe(false);
    expect(await call(local, crashy, "echo", { again: true })).toEqual({ text: '{"again":true}', isError: false });
  });

  test("a program that isn't there says so", async () => {
    const missing = { ...server("missing"), command: ["notes-mcp-not-installed"] };
    await expect(manager().client(missing).callTool("echo", {})).rejects.toThrow("notes-mcp-not-installed wasn't found. Install it first and give its path.");
  });
});
