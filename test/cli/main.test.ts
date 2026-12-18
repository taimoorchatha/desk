import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import packageJson from "../../package.json";
import { parseArgs } from "../../src/cli/args.ts";
import { freePort, leash, runDesk, signIn, startDesk, tempHome } from "./run.ts";

const { base, env } = tempHome();
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("flags are parsed", () => {
  expect(parseArgs([])).toEqual({ action: "serve" });
  expect(parseArgs(["--port", "5000", "--workspace", "ws"])).toEqual({ action: "serve", port: 5000, workspace: "ws" });
  expect(parseArgs(["--port", "5000", "--help"])).toEqual({ action: "help" });
  expect(parseArgs(["--version"])).toEqual({ action: "version" });
});

test("bad flags are refused with the reason", () => {
  expect(parseArgs(["--port"])).toContain("--port needs a port number");
  expect(parseArgs(["--port", "99999"])).toContain('got "99999"');
  expect(parseArgs(["--workspace"])).toBe("--workspace needs a folder");
  expect(parseArgs(["--workspace", "--port"])).toBe('--workspace needs a folder, got "--port"');
  expect(parseArgs(["--port", "--workspace"])).toContain('got "--workspace"');
  expect(parseArgs(["--colour"])).toBe('unknown command or option "--colour"');
});

test("desk service takes install, uninstall or status, and --json only with status", () => {
  expect(parseArgs(["service", "install", "--port", "14151"])).toEqual({ action: "service", service: "install", port: 14151 });
  expect(parseArgs(["service", "status", "--json"])).toEqual({ action: "service", service: "status", json: true });
  expect(parseArgs(["service"])).toBe('service needs install, uninstall or status, got ""');
  expect(parseArgs(["service", "start"])).toBe('service needs install, uninstall or status, got "start"');
  expect(parseArgs(["link", "service", "status"])).toBe("give one command at a time, not both link and service");
  expect(parseArgs(["service", "install", "--json"])).toBe("--json goes only with doctor or service status");
  expect(parseArgs(["link", "--tunnel"])).toEqual({ action: "link", tunnel: true });
  expect(parseArgs(["doctor", "--tunnel"])).toBe("--tunnel goes only with link");
});

test("--revoke-all goes with link, and not with --tunnel", () => {
  expect(parseArgs(["link", "--revoke-all"])).toEqual({ action: "link", revokeAll: true });
  expect(parseArgs(["--revoke-all"])).toBe("--revoke-all goes only with link");
  expect(parseArgs(["link", "--tunnel", "--revoke-all"])).toBe("give --revoke-all or --tunnel, not both");
});

test("desk link --revoke-all signs out every browser and voids the unused link", async () => {
  const port = freePort();
  const home = join(base, "revoke");
  const revokeEnv = { ...env, DESK_HOME: home };
  const { proc, setupUrl } = await startDesk(["--port", String(port)], revokeEnv);
  try {
    const browsers = [await signIn(setupUrl), await signIn(runDesk(["link"], revokeEnv).stdout.trim())];
    const unused = runDesk(["link"], revokeEnv).stdout.trim();
    const statusOf = async (headers: Record<string, string>) => (await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers })).status;
    expect(await statusOf(browsers[0]!)).toBe(200);

    const revoked = runDesk(["link", "--revoke-all"], revokeEnv);
    expect(revoked.stdout).toBe(`Signed out 2 browsers. That was the desk on port ${port}. Run \`desk link\` to sign one in again.\n`);
    expect(revoked.code).toBe(0);
    expect(await Promise.all(browsers.map(statusOf))).toEqual([401, 401]);
    expect((await fetch(unused, { redirect: "manual" })).status).toBe(403);
    expect(existsSync(join(home, "setup-code"))).toBe(false);

    const again = await signIn(runDesk(["link"], revokeEnv).stdout.trim());
    expect(await statusOf(again)).toBe(200);
    expect(runDesk(["link", "--revoke-all"], revokeEnv).stdout).toStartWith("Signed out 1 browser. ");
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);

test("desk link --revoke-all with no desk running says how to start one", () => {
  const revoked = runDesk(["link", "--revoke-all"], { ...env, DESK_HOME: join(base, "nothing") });
  expect(revoked.code).toBe(1);
  expect(revoked.stderr).toContain("no desk is running");
});

test("desk service install refuses to run desk from a checkout", () => {
  const run = runDesk(["service", "install"], env);
  expect(run).toEqual({ code: 1, stdout: "desk: install the desk binary first; a service can't run desk from a checkout\n", stderr: "" });
});

test("in service mode desk never prints a live sign-in link, and desk link still works", async () => {
  const port = freePort();
  const mainPath = join(import.meta.dir, "../../src/main.ts");
  const serviceEnv = { ...env, DESK_HOME: join(base, "service"), DESK_SERVICE: "1" };
  const proc = Bun.spawn([process.execPath, "--no-env-file", "--preload", leash, mainPath, "--port", String(port)], { env: serviceEnv, stdout: "pipe" });
  try {
    let printed = "";
    for await (const chunk of proc.stdout) {
      printed += new TextDecoder().decode(chunk);
      if (printed.includes("desk link")) break;
    }
    expect(printed).toContain("desk: running as a service; run `desk link` for a sign-in link\n");
    expect(printed).not.toContain("/setup?code=");
    expect(runDesk(["link"], serviceEnv).stdout).toStartWith(`http://127.0.0.1:${port}/setup?code=`);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);

test("desk --version prints the version from package.json", () => {
  expect(runDesk(["--version"], env)).toEqual({ code: 0, stdout: `desk ${packageJson.version}\n`, stderr: "" });
});

test("desk --help prints the usage, and a bad flag prints it with the error", () => {
  const help = runDesk(["--help"], env);
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("Usage: desk");
  const bad = runDesk(["--nope"], env);
  expect(bad.code).toBe(2);
  expect(bad.stderr).toContain('desk: unknown command or option "--nope"');
  expect(bad.stderr).toContain("Usage: desk");
});

test("a bad environment variable can't stop --help or --version, and is reported plainly", () => {
  const bad = { ...env, DESK_PORT: "abc", DESK_MAX_TOKENS: "x" };
  expect(runDesk(["--version"], bad).code).toBe(0);
  expect(runDesk(["--help"], bad).code).toBe(0);
  expect(runDesk(["link"], bad)).toEqual({ code: 2, stdout: "", stderr: 'desk: DESK_PORT must be a port number, got "abc"\n' });
});

test("--port wins over a DESK_PORT that isn't a port", async () => {
  const port = freePort();
  const { proc, setupUrl } = await startDesk(["--port", String(port)], { ...env, DESK_PORT: "abc" });
  proc.kill();
  await proc.exited;
  expect(setupUrl).toStartWith(`http://127.0.0.1:${port}/setup?code=`);
}, 20_000);

test("--port and --workspace win over DESK_PORT and DESK_WORKSPACE, and /api/status has the version", async () => {
  const port = freePort();
  const flagWorkspace = join(base, "flag-ws");
  mkdirSync(flagWorkspace);
  const fromEnv = { ...env, DESK_PORT: String(freePort()) };
  const { proc, setupUrl } = await startDesk(["--port", String(port), "--workspace", flagWorkspace], fromEnv);
  try {
    expect(setupUrl).toStartWith(`http://127.0.0.1:${port}/setup?code=`);
    const status = await (await fetch(`http://127.0.0.1:${port}/api/status`, { headers: await signIn(setupUrl) })).json();
    expect(status.version).toBe(packageJson.version);
    expect(status.defaultWorkspace).toBe(flagWorkspace);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);

test("desk link prints a fresh sign-in link, and the older link stops working", async () => {
  const port = freePort();
  const { proc, setupUrl } = await startDesk(["--port", String(port)], env);
  try {
    const link = runDesk(["link"], env);
    expect(link.code).toBe(0);
    const fresh = link.stdout.trim();
    expect(fresh).toStartWith(`http://127.0.0.1:${port}/setup?code=`);
    expect(fresh).not.toBe(setupUrl);
    expect(readFileSync(join(env.DESK_HOME!, "setup-code"), "utf8")).toBe(new URL(fresh).searchParams.get("code")!);
    expect((await fetch(setupUrl, { redirect: "manual" })).status).toBe(403);
    expect((await signIn(fresh)).cookie).toStartWith(`desk_session_${port}=`);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);

test("a browser signed in with a link is listed, and can sign out", async () => {
  const port = freePort();
  // Its own data, so the browsers the other tests signed in aren't listed.
  const { proc, setupUrl } = await startDesk(["--port", String(port)], { ...env, DESK_HOME: join(base, "sessions") });
  try {
    const headers = { ...(await signIn(setupUrl)), origin: `http://127.0.0.1:${port}`, "content-type": "application/json" };
    const list = () => fetch(`http://127.0.0.1:${port}/api/sessions`, { headers });
    expect(await (await list()).json()).toMatchObject([{ method: "link", current: true }]);
    const signOut = await fetch(`http://127.0.0.1:${port}/api/sign-out`, { method: "POST", headers, body: "{}" });
    expect(signOut.status).toBe(200);
    expect((await list()).status).toBe(401);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);

test("a second desk can't take a port a desk already serves", async () => {
  const port = freePort();
  const { proc } = await startDesk(["--port", String(port)], env);
  try {
    const second = runDesk(["--port", String(port)], { ...env, DESK_HOME: join(base, "second") });
    expect(second.code).toBe(1);
    expect(second.stderr).toBe(`desk: port ${port} is in use; pick another with --port\n`);
    expect(runDesk(["link"], env).stdout).toStartWith(`http://127.0.0.1:${port}/setup?code=`);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);

test("desk link with no desk running says how to start one", () => {
  const link = runDesk(["link"], { ...env, DESK_HOME: join(base, "nothing") });
  expect(link.code).toBe(1);
  expect(link.stderr).toContain("no desk is running");
});

test("bun run dev link asks the dev desk, in ~/.desk-dev", async () => {
  const devEnv = { ...env, DESK_HOME: join(env.HOME!, ".desk-dev") };
  const { proc } = await startDesk(["--port", String(freePort())], devEnv);
  try {
    const { DESK_HOME, ...launching } = devEnv;
    const devPath = join(import.meta.dir, "../../src/dev.ts");
    const link = Bun.spawnSync([process.execPath, "--no-env-file", devPath, "link"], { env: launching });
    expect(link.stdout.toString()).toContain("/setup?code=");
    expect(link.exitCode).toBe(0);
    // A flag after `link` reaches desk: this signs out, and prints no new link.
    const revoked = Bun.spawnSync([process.execPath, "--no-env-file", devPath, "link", "--revoke-all"], { env: launching });
    expect(revoked.stdout.toString()).toStartWith("Signed out 0 browsers. ");
    expect(revoked.stdout.toString()).not.toContain("/setup?code=");
    expect(revoked.exitCode).toBe(0);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 20_000);
