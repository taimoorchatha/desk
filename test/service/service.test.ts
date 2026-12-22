import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import packageJson from "../../package.json";
import { linkSocketPath, serveLinkSocket } from "../../src/http/link.ts";
import { type Host, runCommand, runService } from "../../src/service/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { coreMigrations } from "../../src/store/events.ts";
import { freePort } from "../cli/run.ts";
import { fakeHost, LINGER_ON } from "./host.ts";

const homes: string[] = [];
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

function linuxHost(answers = {}) {
  const fake = fakeHost("linux", { ...LINGER_ON, ...answers });
  homes.push(fake.home);
  const unit = join(fake.home, "config", "systemd", "user", "desk.service");
  return { ...fake, unit };
}

const install = (host: Host, port: number, workspace?: string) => runService("install", { port, workspace, json: false }, host);

test("a path systemd or a plist would read differently is refused before anything runs", async () => {
  for (const bad of ["/opt/de%sk", "/opt/$HOME", "/opt/my desk", "/opt/it's", '/opt/"desk"', "/opt/<desk>"]) {
    const asBinary = linuxHost();
    asBinary.host.execPath = bad;
    expect(await install(asBinary.host, freePort())).toBe(1);
    expect(asBinary.printed[0]).toContain(JSON.stringify(bad));
    const asWorkspace = linuxHost();
    expect(await install(asWorkspace.host, freePort(), bad)).toBe(1);
    for (const fake of [asBinary, asWorkspace]) {
      expect(existsSync(fake.unit)).toBe(false);
      expect(fake.calls).toEqual([]);
    }
  }
});

test("a taken port exits 3 and writes nothing", async () => {
  const { host, unit, printed } = linuxHost();
  const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  try {
    expect(await install(host, taken.port!)).toBe(3);
    expect(printed).toEqual([`desk: port ${taken.port} is in use on 127.0.0.1; pick another with --port`]);
    expect(existsSync(unit)).toBe(false);
  } finally {
    taken.stop(true);
  }
});

test("installing again over the running service doesn't count its own port as taken", async () => {
  const fake = linuxHost({ "is-active": { code: 0 } });
  const port = freePort();
  expect(await install(fake.host, port)).toBe(0);
  const taken = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
  try {
    expect(await install(fake.host, port, "/srv/work")).toBe(0);
    expect(readFileSync(fake.unit, "utf8")).toContain(`--port ${port} --workspace /srv/work\n`);
    expect(fake.calls.at(-1)).toBe("/usr/bin/systemctl --user restart desk.service");
  } finally {
    taken.stop(true);
  }
});

test("status --json gives installed, running, port, version and linger", async () => {
  const fake = linuxHost({ "is-active": { code: 3 } });
  await runService("status", { port: 0, json: true }, fake.host);
  expect(JSON.parse(fake.printed[0]!)).toEqual({ installed: false, running: false, port: null, linger: true, version: packageJson.version });
  const port = freePort();
  await install(fake.host, port);
  fake.printed.length = 0;
  await runService("status", { port: 0, json: true }, fake.host);
  expect(JSON.parse(fake.printed[0]!)).toEqual({ installed: true, running: false, port, linger: true, version: packageJson.version });
  await runService("status", { port: 0, json: false }, fake.host);
  expect(fake.printed[1]).toBe(`desk service: on port ${port}, not running`);
});

test("a checkout can't install, and other systems are told what's supported", async () => {
  const checkout = linuxHost();
  checkout.host.compiled = false;
  expect(await install(checkout.host, freePort())).toBe(1);
  expect(checkout.printed).toEqual(["desk: install the desk binary first; a service can't run desk from a checkout"]);
  expect(checkout.calls).toEqual([]);
  const other = fakeHost("freebsd");
  homes.push(other.home);
  expect(await runService("status", { port: 0, json: true }, other.host)).toBe(1);
  expect(other.printed).toEqual(["desk: desk service runs on Linux and macOS, not freebsd"]);
});

test("a desk started by hand on ~/.desk stops the install, which exits 5 and writes nothing", async () => {
  const { host, unit, calls, printed, home } = linuxHost();
  mkdirSync(join(home, ".desk"), { mode: 0o700 });
  const byHand = serveLinkSocket(linkSocketPath(join(home, ".desk")), () => "http://127.0.0.1:4331/setup?code=ab");
  try {
    expect(await install(host, freePort())).toBe(5);
    expect(printed).toEqual([`desk: a desk you started by hand holds ${join(home, ".desk")}; stop it first, then install again`]);
    expect(existsSync(unit)).toBe(false);
    expect(calls.filter((call) => call.includes("systemctl"))).toEqual(["/usr/bin/systemctl --user show-environment"]);
  } finally {
    byHand.stop(true);
  }
});

// Issue #97: the service must not open a data folder another program made.
function refusesForeign(fake: ReturnType<typeof linuxHost>, folder: string) {
  expect(fake.printed).toEqual([
    `desk: ${folder} holds files desk didn't make (no desk.db of desk's), so the service won't use it. Pick another data folder: DESK_HOME=/path/to/folder desk service install`,
  ]);
  expect(existsSync(fake.unit)).toBe(false);
  // Only status's read-only probe of the user bus; nothing that changes a unit.
  expect(fake.calls.filter((call) => call.includes("systemctl"))).toEqual(["/usr/bin/systemctl --user show-environment"]);
}

test("a ~/.desk holding another program's desk.db stops the install, which exits 6 and leaves it unchanged", async () => {
  const fake = linuxHost();
  const folder = join(fake.home, ".desk");
  mkdirSync(folder);
  const foreign = new Database(join(folder, "desk.db"), { create: true });
  foreign.run("CREATE TABLE notes (body TEXT)");
  foreign.run("INSERT INTO notes VALUES ('not desk')");
  foreign.close();
  const before = readFileSync(join(folder, "desk.db"));
  const listed = readdirSync(folder).sort();
  expect(await install(fake.host, freePort())).toBe(6);
  refusesForeign(fake, folder);
  expect(readFileSync(join(folder, "desk.db"))).toEqual(before);
  expect(readdirSync(folder).sort()).toEqual(listed);
});

test("a folder with other files and no desk.db, a desk.db that isn't SQLite, and a plain file are all refused", async () => {
  const otherFiles = linuxHost();
  mkdirSync(join(otherFiles.home, ".desk"));
  writeFileSync(join(otherFiles.home, ".desk", "settings.json"), "{}");
  const notSqlite = linuxHost();
  mkdirSync(join(notSqlite.home, ".desk"));
  writeFileSync(join(notSqlite.home, ".desk", "desk.db"), "another program's data");
  const plainFile = linuxHost();
  writeFileSync(join(plainFile.home, ".desk"), "a file");
  for (const fake of [otherFiles, notSqlite, plainFile]) {
    expect(await install(fake.host, freePort())).toBe(6);
    refusesForeign(fake, join(fake.home, ".desk"));
  }
});

test("desk's own folder, an empty one and none at all are taken, and the unit pins the folder", async () => {
  const ownFolder = linuxHost();
  mkdirSync(join(ownFolder.home, ".desk"));
  const db = openDb(join(ownFolder.home, ".desk", "desk.db"));
  migrate(db, coreMigrations);
  db.close();
  const empty = linuxHost();
  mkdirSync(join(empty.home, ".desk"));
  const none = linuxHost();
  for (const fake of [ownFolder, empty, none]) {
    expect(await install(fake.host, freePort())).toBe(0);
    expect(readFileSync(fake.unit, "utf8")).toContain(`Environment=DESK_HOME=${join(fake.home, ".desk")}\n`);
  }
});

test("DESK_HOME picks the service's data folder, and a foreign one there is refused too", async () => {
  const chosen = linuxHost();
  chosen.host.env.DESK_HOME = join(chosen.home, "release-desk");
  expect(await install(chosen.host, freePort())).toBe(0);
  expect(readFileSync(chosen.unit, "utf8")).toContain(`Environment=DESK_HOME=${join(chosen.home, "release-desk")}\n`);
  const foreign = linuxHost();
  const folder = join(foreign.home, "other-app");
  mkdirSync(folder);
  writeFileSync(join(folder, "config.toml"), "");
  foreign.host.env.DESK_HOME = folder;
  expect(await install(foreign.host, freePort())).toBe(6);
  refusesForeign(foreign, folder);
});

test("a desk started by hand on the DESK_HOME folder stops the install", async () => {
  const { host, unit, printed, home } = linuxHost();
  const folder = join(home, "dev-desk");
  mkdirSync(folder, { mode: 0o700 });
  host.env.DESK_HOME = folder;
  const byHand = serveLinkSocket(linkSocketPath(folder), () => "http://127.0.0.1:4331/setup?code=ab");
  try {
    expect(await install(host, freePort())).toBe(5);
    expect(printed).toEqual([`desk: a desk you started by hand holds ${folder}; stop it first, then install again`]);
    expect(existsSync(unit)).toBe(false);
  } finally {
    byHand.stop(true);
  }
});

// A data folder a desk has run on: it holds desk's own desk.db.
function deskFolder(folder: string) {
  mkdirSync(folder, { mode: 0o700, recursive: true });
  const db = openDb(join(folder, "desk.db"));
  migrate(db, coreMigrations);
  db.close();
}

test("a service running on one folder doesn't let a desk started by hand on another through", async () => {
  const fake = linuxHost({ "is-active": { code: 0 } });
  const port = freePort();
  expect(await install(fake.host, port)).toBe(0);
  const before = readFileSync(fake.unit, "utf8");
  const folder = join(fake.home, "dev-desk");
  deskFolder(folder);
  const byHand = serveLinkSocket(linkSocketPath(folder), () => "http://127.0.0.1:4331/setup?code=ab");
  try {
    fake.calls.length = 0;
    fake.printed.length = 0;
    fake.host.env.DESK_HOME = folder;
    expect(await install(fake.host, port)).toBe(5);
    expect(fake.printed).toEqual([`desk: a desk you started by hand holds ${folder}; stop it first, then install again`]);
    expect(readFileSync(fake.unit, "utf8")).toBe(before);
    expect(fake.calls.filter((call) => call.includes("systemctl") && !call.includes("is-active") && !call.includes("show-environment"))).toEqual([]);
  } finally {
    byHand.stop(true);
  }
});

test("the running service answering on its own folder doesn't stop installing again, and a unit from before DESK_HOME means ~/.desk", async () => {
  const fake = linuxHost({ "is-active": { code: 0 } });
  const port = freePort();
  const folder = join(fake.home, ".desk");
  deskFolder(folder);
  // A unit written before the data folder was pinned: its service ran on ~/.desk.
  mkdirSync(join(fake.home, "config", "systemd", "user"), { recursive: true });
  writeFileSync(fake.unit, `[Service]\nExecStart=/home/alice/.local/bin/desk --port ${port}\n`);
  const service = serveLinkSocket(linkSocketPath(folder), () => "http://127.0.0.1:4331/setup?code=ab");
  try {
    expect(await install(fake.host, port)).toBe(0);
    expect(readFileSync(fake.unit, "utf8")).toContain(`Environment=DESK_HOME=${folder}\n`);
  } finally {
    service.stop(true);
  }
});

// Root reads any folder, so there's nothing to refuse.
test.skipIf(process.getuid?.() === 0)("a folder desk can't read, or can't reach, is refused with one plain line, exit 6", async () => {
  const unlisted = linuxHost();
  const locked = join(unlisted.home, ".desk");
  mkdirSync(locked, { mode: 0o000 });
  const unreachable = linuxHost();
  const parent = join(unreachable.home, "locked");
  mkdirSync(parent, { mode: 0o000 });
  unreachable.host.env.DESK_HOME = join(parent, "desk");
  try {
    for (const [fake, folder] of [[unlisted, locked], [unreachable, join(parent, "desk")]] as const) {
      expect(await install(fake.host, freePort())).toBe(6);
      expect(fake.printed).toEqual([`desk: can't read ${folder} (EACCES), so the service won't use it. Pick another data folder: DESK_HOME=/path/to/folder desk service install`]);
      expect(existsSync(fake.unit)).toBe(false);
      expect(fake.calls.filter((call) => call.includes("systemctl"))).toEqual(["/usr/bin/systemctl --user show-environment"]);
    }
  } finally {
    chmodSync(locked, 0o700);
    chmodSync(parent, 0o700);
  }
});

// systemd.ts reads 127 as "there is no systemctl here".
test("a program that isn't there answers 127 with the spawn error", () => {
  const answer = runCommand(["/nonexistent/desk-test/systemctl", "--user", "show-environment"]);
  expect(answer.code).toBe(127);
  expect(answer.stderr).toContain("ENOENT");
});

// With no user bus the running service is the system unit, which the by-hand check must know too.
test("a running system unit on this folder doesn't stop installing again", async () => {
  const port = freePort();
  const answers: Record<string, { code?: number; stdout?: string; stderr?: string }> = {
    "show-environment": { code: 1, stderr: "Failed to connect to bus: No such file or directory\n" },
    "show desk-alice.service --property=LoadState": { stdout: `LoadState=loaded\nActiveState=active\nUser=alice\nExecStart={ argv[]=/home/alice/.local/bin/desk --port ${port} ; }\n` },
  };
  const fake = fakeHost("linux", answers);
  homes.push(fake.home);
  const folder = join(fake.home, ".desk");
  deskFolder(folder);
  // fakeHost reads its answers as each command runs, so this one can name the temp folder.
  answers["--property=Environment"] = { stdout: `Environment=DESK_HOME=${folder} DESK_NO_OPEN=1 DESK_SERVICE=1\n` };
  const service = serveLinkSocket(linkSocketPath(folder), () => "http://127.0.0.1:4331/setup?code=ab");
  try {
    expect(await install(fake.host, port)).toBe(4);
    expect(fake.printed[0]).toContain("cat > /etc/systemd/system/desk-alice.service");
  } finally {
    service.stop(true);
  }
});
