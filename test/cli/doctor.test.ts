import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "../../src/cli/args.ts";
import { checkBun, checkCredentials, checkDataFolder, checkDiskSpace, checkExportedSecrets, checkGit, checkModel, checkPort, checkRipgrep, checkSandbox, checkService, checkWorkspace, formatCheck, modelFix } from "../../src/cli/doctor.ts";
import { config } from "../../src/config.ts";
import { linkSocketPath, serveLinkSocket } from "../../src/http/link.ts";
import { createConnection } from "../../src/llm/connection.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import type { Llm } from "../../src/types.ts";
import { fakeApi, GOOD_KEY, useFakeHome } from "../llm/fake-api.ts";
import { fakeHost } from "../service/host.ts";
import { freePort, runDesk, tempHome } from "./run.ts";

const { base, env } = tempHome();
const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = env.HOME;
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

test("the sandbox check runs a real command that can't read a hidden file", async () => {
  if (!sandboxAvailable()) return;
  expect(await checkSandbox()).toEqual({ name: "sandbox", ok: true, detail: `${sandboxAvailable()} confined a test command` });
});

// A fake bwrap that only answers --version, as an old distro's would.
function fakeBwrap(version: string): string {
  const path = join(base, `bwrap-${version}`);
  writeFileSync(path, `#!/bin/sh\necho "bubblewrap ${version}"\n`);
  chmodSync(path, 0o755);
  return path;
}

test("the sandbox check names a bubblewrap too old for desk, what it needs and how to get it (#99)", async () => {
  const old = fakeBwrap("0.3.0");
  const check = await checkSandbox(old);
  expect(check.ok).toBe(false);
  expect(formatCheck(check)).toBe(
    `FAIL  sandbox: the bubblewrap at ${old} is version 0.3.0, and desk needs 0.3.1 or newer to start commands in it. ` +
      "To fix: install bubblewrap 0.3.1 or newer from your distro, or build a newer release from " +
      "https://github.com/containers/bubblewrap/releases and copy its bwrap to /usr/local/bin, which desk " +
      "looks in before /usr/bin; then restart desk.",
  );
});

test("a bubblewrap of 0.4 or later passes the version check and runs the real test command", async () => {
  if (!sandboxAvailable()) return;
  for (const version of ["0.4.0", "0.10.0"]) {
    expect(await checkSandbox(fakeBwrap(version))).toEqual({ name: "sandbox", ok: true, detail: `${sandboxAvailable()} confined a test command` });
  }
});

test("the sandbox check fails when desk runs commands unsandboxed", async () => {
  config.unsandboxed = true;
  try {
    const check = await checkSandbox();
    expect(check.ok).toBe(false);
    expect(formatCheck(check)).toBe("FAIL  sandbox: off, because DESK_UNSANDBOXED=1 is set. To fix: start desk without DESK_UNSANDBOXED.");
  } finally {
    config.unsandboxed = false;
  }
});

test("the sandbox check reports the Settings switch: off fails and says where to turn it back on", async () => {
  const savedDeskHome = config.home;
  config.home = join(base, "switch-home");
  mkdirSync(config.home, { recursive: true });
  try {
    writeFileSync(join(config.home, "permissions.json"), JSON.stringify({ rules: [], sandbox: { on: false } }));
    const check = await checkSandbox();
    expect(formatCheck(check)).toBe(`FAIL  sandbox: off, because "Run commands in the sandbox" is off in Settings → Guard rails. To fix: turn it back on there (sandbox.on in permissions.json).`);
    // DESK_UNSANDBOXED=1 wins for its run, so the check names it instead.
    config.unsandboxed = true;
    expect((await checkSandbox()).detail).toBe("off, because DESK_UNSANDBOXED=1 is set");
  } finally {
    config.unsandboxed = false;
    config.home = savedDeskHome;
  }
});

test("the model check lists models, and says why and how to fix it when that fails", async () => {
  const ok = await checkModel(createFakeLlm([]));
  expect(ok.ok).toBe(true);
  expect(ok.detail).toContain("the credentials work");
  expect((await checkModel(null)).detail).toBe("DESK_LLM=fake, so replies are canned");

  const refused: Llm = { listModels: () => Promise.reject(new Error("invalid x-api-key")), stream: () => Promise.reject() };
  const failed = await checkModel(refused);
  expect(failed.ok).toBe(false);
  expect(failed.detail).toBe("listing models failed: invalid x-api-key");
  expect(failed.fix).toBe(modelFix());

  const hung: Llm = { listModels: () => new Promise(() => {}), stream: () => Promise.reject() };
  expect((await checkModel(hung, 10)).detail).toBe("listing models failed: no answer in 0.01 s");
});

test("the model check tries credentials in desk's order, so a key saved from the browser counts", async () => {
  const fake = useFakeHome();
  try {
    const api = fakeApi();
    const connection = () => createConnection({ home: fake.home, env: {}, forceFake: false, fetch: api.fetch });
    const none = await checkCredentials(connection());
    expect(none.ok).toBe(false);
    expect(none.detail).toBe("no credentials work: the ant profile: not signed in");
    expect(none.fix).toBe(modelFix());

    writeFileSync(join(fake.home, "credentials.json"), JSON.stringify({ anthropic: { apiKey: GOOD_KEY } }));
    expect(await checkCredentials(connection())).toEqual({ name: "model", ok: true, detail: "the credentials work (1 models)" });
  } finally {
    fake.restore();
  }
});

test("the model advice names ~/.env only when desk runs from a checkout, which reads it", () => {
  const ways = "start desk and paste a key on the connect screen, export ANTHROPIC_API_KEY in the shell that starts desk";
  expect(modelFix("/$bunfs/root")).toBe(`${ways}, or run \`ant auth login\`.`);
  expect(modelFix()).toBe(`${ways}, put it in ~/.env, or run \`ant auth login\`.`);
});

test("bun's version is checked, and a missing rg or git says how to install it", () => {
  expect(formatCheck(checkBun())).toBe(`ok    bun: ${process.versions.bun}`);
  expect(formatCheck(checkBun("/$bunfs/root"))).toBe(`ok    bun: built in (${process.versions.bun})`);
  const empty = join(base, "empty-bin");
  mkdirSync(empty);
  expect(formatCheck(checkRipgrep(empty))).toContain("rg isn't on PATH, so search uses a slower scan. To fix: install ripgrep");
  expect(formatCheck(checkGit(empty))).toContain(`git isn't in ${empty}, so checkpoints and rewind fail. To fix: install git`);
  expect(checkGit().ok).toBe(true);
});

test("the port check passes a free port or this DESK_HOME's desk, and fails anything else", async () => {
  const port = freePort();
  const home = join(base, "port-home");
  mkdirSync(home);
  expect((await checkPort(port, home)).detail).toBe(`${port} is free`);
  const desk = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("Unauthorized", { status: 401 }) });
  expect(formatCheck(await checkPort(port, home))).toBe(
    `FAIL  port: another desk (data in a different folder) is serving ${port}. To fix: pick another port with --port.`,
  );
  const socket = serveLinkSocket(linkSocketPath(home), () => "link");
  expect(await checkPort(port, home)).toMatchObject({ ok: true, detail: `desk is already running on ${port}` });
  socket.stop(true);
  desk.stop(true);
  const other = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("hello") });
  expect(await checkPort(port, home)).toMatchObject({ ok: false, detail: `${port} is in use by another program` });
  other.stop(true);
});

test("the data folder must be readable only by its owner", () => {
  const home = join(base, "data");
  expect(checkDataFolder(home).ok).toBe(true);
  mkdirSync(home, { mode: 0o700 });
  expect(checkDataFolder(home).detail).toBe(`${home} is readable only by you`);
  chmodSync(home, 0o755);
  expect(formatCheck(checkDataFolder(home))).toBe(`FAIL  data folder: ${home} can be read by other users. To fix: run \`chmod 700 ${home}\`.`);
  const file = join(base, "data-file");
  writeFileSync(file, "", { mode: 0o644 });
  expect(formatCheck(checkDataFolder(file))).toBe(`FAIL  data folder: ${file} is not a folder. To fix: move that file away, or set DESK_HOME to a folder.`);
});

test("the workspace must be a folder, or makeable, and somewhere desk may work", () => {
  const folder = join(base, "work");
  mkdirSync(folder);
  expect(checkWorkspace(folder)).toMatchObject({ ok: true, detail: `${folder} is a folder desk can work in` });
  expect(checkWorkspace(join(folder, "a", "b"))).toMatchObject({ ok: true, detail: `${join(folder, "a", "b")} will be made at the first start` });
  const file = join(base, "work-file");
  writeFileSync(file, "");
  expect(checkWorkspace(file)).toMatchObject({ ok: false, detail: `${file} is not a folder` });
  expect(formatCheck(checkWorkspace(join(file, "ws")))).toBe(
    `FAIL  workspace: ${join(file, "ws")} can't be made, because ${file} is a file. To fix: move that file away, or start desk with --workspace and a folder.`,
  );
  expect(checkWorkspace(env.HOME)).toMatchObject({ ok: false, detail: `${env.HOME} can't be a workspace: it is / or your home folder` });
});

test("a missing workspace under a folder desk can't write fails", () => {
  const readOnly = join(base, "read-only");
  mkdirSync(readOnly);
  chmodSync(readOnly, 0o555);
  try {
    expect(formatCheck(checkWorkspace(join(readOnly, "ws")))).toBe(
      `FAIL  workspace: ${join(readOnly, "ws")} can't be made, because ${readOnly} is not writable. To fix: start desk with --workspace and another folder.`,
    );
  } finally {
    chmodSync(readOnly, 0o755);
  }
});

test("the disk check reports free space and fails below the minimum", () => {
  const missing = join(base, "not-yet", "home");
  expect(checkDiskSpace(missing)).toMatchObject({ ok: true, detail: expect.stringMatching(/^\d+\.\d GB free for /) });
  expect(checkDiskSpace(missing, 1e12)).toMatchObject({ ok: false, fix: "free up space; desk wants at least 1000000000000 GB." });
});

test("exported secrets are named, never shown, and fail the check", () => {
  const value = "sk_live_do-not-print-me";
  const env = { STRIPE_SECRET: value, NPM_TOKEN: value, db_password: value, PATH: "/bin", KEYBOARD: "us", EMPTY_TOKEN: "" };
  const startedWith = Object.entries(env).map(([name, value]) => ` ${name}=${value}`).join("");
  const check = checkExportedSecrets(env, startedWith);
  expect(check).toMatchObject({ ok: false, detail: "NPM_TOKEN, STRIPE_SECRET, db_password" });
  expect(formatCheck(check)).toBe(
    "FAIL  exported secrets: NPM_TOKEN, STRIPE_SECRET, db_password. To fix: unset these in the shell that starts desk; " +
      "every program started from that shell exposes them to sandboxed commands; use the connect screen for the model key.",
  );
  expect(formatCheck(check)).not.toContain(value);
  expect(checkExportedSecrets({ PATH: "/bin", HOME: "/h" }, " PATH=/bin HOME=/h").detail).toBe("no exported variable is named like a secret");
});

test("public and publishable keys pass, a secret key still fails", () => {
  const publicOnly = { KITTY_PUBLIC_KEY: "pk", STRIPE_PUBLISHABLE_KEY: "pk_live_x" };
  const publicStartedWith = " KITTY_PUBLIC_KEY=pk STRIPE_PUBLISHABLE_KEY=pk_live_x";
  expect(checkExportedSecrets(publicOnly, publicStartedWith)).toMatchObject({ ok: true });
  const withSecret = { ...publicOnly, STRIPE_SECRET_KEY: "sk_live_x" };
  const check = checkExportedSecrets(withSecret, `${publicStartedWith} STRIPE_SECRET_KEY=sk_live_x`);
  expect(check).toMatchObject({ ok: false, detail: "STRIPE_SECRET_KEY" });
});

// bun keeps what it loads from an env file in its own memory, where no
// sandboxed command can read it, so only the exported name is flagged.
test("a secret loaded from an env file isn't flagged, an exported one is", () => {
  const envFile = join(base, "secrets.env");
  writeFileSync(envFile, "FILE_ONLY_SECRET=from-file\n");
  const doctorPath = join(import.meta.dir, "../../src/cli/doctor.ts");
  const script = `import { checkExportedSecrets } from ${JSON.stringify(doctorPath)}; console.log(checkExportedSecrets().detail);`;
  const childEnv = { PATH: "/usr/bin:/bin", HOME: env.HOME, EXPORTED_TOKEN: "from-shell" };
  const run = Bun.spawnSync([process.execPath, `--env-file=${envFile}`, "-e", script], { env: childEnv });
  expect(run.stderr.toString()).toBe("");
  expect(run.stdout.toString()).toBe("EXPORTED_TOKEN\n");
});

test("desk doctor prints one line per check and fails if any check fails", () => {
  expect(parseArgs(["doctor", "--port", "5000"])).toEqual({ action: "doctor", port: 5000 });
  expect(parseArgs(["doctor", "link"])).toBe("give one command at a time, not both doctor and link");
  const run = runDesk(["doctor", "--port", String(freePort())], env);
  const lines = run.stdout.trim().split("\n");
  const names = lines.map((line) => line.slice(6).split(":")[0]);
  expect(names).toEqual(["sandbox", "model", "port", "service", "data folder", "workspace", "bun", "ripgrep", "git", "browser", "disk space", "exported secrets"]);
  const allOk = lines.every((line) => line.startsWith("ok  "));
  expect(run.code).toBe(allOk ? 0 : 1);
  const leaky = runDesk(["doctor", "--port", String(freePort())], { ...env, STRIPE_SECRET: "sk_live_do-not-print-me" });
  expect(leaky.code).toBe(1);
  expect(leaky.stdout).toContain("FAIL  exported secrets: STRIPE_SECRET. To fix:");
  expect(leaky.stdout + leaky.stderr).not.toContain("sk_live_do-not-print-me");
}, 40_000);

test("the service check passes with no service, and wants an installed one running and lingering", () => {
  const homes: string[] = [];
  const machine = (running: number, linger: string) => {
    const fake = fakeHost("linux", { "is-active": { code: running }, "show-user": { stdout: `Linger=${linger}\n` } });
    homes.push(fake.home);
    return fake;
  };
  const stopped = machine(3, "yes");
  expect(checkService(stopped.host)).toEqual({ name: "service", ok: true, detail: "not installed, so desk runs only while you start it" });
  const unit = join(stopped.home, "config", "systemd", "user", "desk.service");
  mkdirSync(join(unit, ".."), { recursive: true });
  writeFileSync(unit, "ExecStart=/opt/desk --port 14151\n");
  expect(formatCheck(checkService(stopped.host))).toBe(
    "FAIL  service: installed on port 14151, but not running. To fix: run `desk service install --port 14151` again.",
  );
  const noLinger = { ...machine(0, "no").host, env: stopped.host.env };
  expect(checkService(noLinger)).toMatchObject({ ok: false, detail: "running, but it stops when you log out", fix: "run `sudo loginctl enable-linger alice`." });
  const running = { ...machine(0, "yes").host, env: stopped.host.env };
  expect(checkService(running)).toEqual({ name: "service", ok: true, detail: "running on port 14151" });
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

test("with no systemd user bus the service line says so and gives the way out", () => {
  const noBus = { "show-environment": { code: 1, stderr: "Failed to connect to bus: No such file or directory\n" } };
  const bare = fakeHost("linux", { ...noBus, "show desk-alice.service": { stdout: "LoadState=not-found\n" } });
  expect(formatCheck(checkService(bare.host))).toBe(
    "ok    service: not installed, and this machine has no systemd user bus (Failed to connect to bus: No such file or directory), so a user service can't run here; `desk service install` prints a system unit and the one sudo command that installs it",
  );
  const systemUnit = "ExecStart={ argv[]=/opt/desk --port 14151 ; }\nUser=alice\nLoadState=loaded\nActiveState=active\n";
  const installed = fakeHost("linux", { ...noBus, "show desk-alice.service": { stdout: systemUnit } });
  expect(checkService(installed.host)).toEqual({
    name: "service",
    ok: true,
    detail: "running on port 14151, as the system service desk-alice.service (this machine has no systemd user bus)",
  });
  const mac = fakeHost("darwin", noBus);
  expect(checkService(mac.host).detail).toBe("not installed, so desk runs only while you start it");
  for (const home of [bare.home, installed.home, mac.home]) rmSync(home, { recursive: true, force: true });
});

test("where systemd doesn't run the machine, the service line offers no system unit", () => {
  const noBus = { "show-environment": { code: 1, stderr: "Failed to connect to bus: No such file or directory\n" } };
  const notBooted = { "show --property=Version": { code: 1, stderr: "System has not been booted with systemd as init system (PID 1). Can't operate.\n" } };
  const container = fakeHost("linux", { ...noBus, ...notBooted });
  const noSystemctl = fakeHost("linux", { "show-environment": { code: 127, stderr: "ENOENT: no such file or directory, posix_spawn '/usr/bin/systemctl'" } });
  for (const fake of [container, noSystemctl]) {
    expect(checkService(fake.host)).toEqual({ name: "service", ok: true, detail: "not installed, so desk runs only while you start it" });
    rmSync(fake.home, { recursive: true, force: true });
  }
});

test("a user service seen from a shell that can't reach the user manager is named, with the way out", () => {
  const noRuntimeDir = { "show-environment": { code: 1, stderr: "Failed to connect to bus: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined\n" } };
  const fake = fakeHost("linux", { ...noRuntimeDir, "show desk-alice.service": { stdout: "LoadState=not-found\n" }, "show-user": { stdout: "Linger=yes\n" } });
  const unit = join(fake.home, "config", "systemd", "user", "desk.service");
  mkdirSync(join(unit, ".."), { recursive: true });
  writeFileSync(unit, "ExecStart=/opt/desk --port 14151\n");
  expect(formatCheck(checkService(fake.host))).toBe(
    "FAIL  service: installed on port 14151, but this shell can't reach your user manager to check it (Failed to connect to bus: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined). " +
      "To fix: run `export XDG_RUNTIME_DIR=/run/user/501` and desk doctor again, or log in over SSH as alice.",
  );
  rmSync(fake.home, { recursive: true, force: true });
});

test("desk doctor --json prints every check as {name, ok, detail, fix?}", () => {
  const run = runDesk(["doctor", "--json", "--port", String(freePort())], { ...env, STRIPE_SECRET: "sk_live_x" });
  expect(run.code).toBe(1);
  const checks = JSON.parse(run.stdout) as Record<string, unknown>[];
  expect(checks.map((check) => check.name)).toContain("service");
  for (const check of checks) {
    const keys = Object.keys(check).sort();
    expect(keys.join(",")).toMatch(/^detail,(fix,)?name,ok$/);
    expect(typeof check.ok).toBe("boolean");
  }
  expect(checks.find((check) => check.name === "exported secrets")).toMatchObject({ ok: false, detail: "STRIPE_SECRET" });
}, 40_000);
