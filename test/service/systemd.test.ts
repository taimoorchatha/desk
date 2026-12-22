import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as systemd from "../../src/service/systemd.ts";
import { fakeHost, LINGER_ON } from "./host.ts";

const homes: string[] = [];
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

function linuxHost(answers = {}) {
  const fake = fakeHost("linux", { ...LINGER_ON, ...answers });
  homes.push(fake.home);
  const unit = join(fake.home, "config", "systemd", "user", "desk.service");
  return { ...fake, unit };
}

test("the unit runs this binary with a fixed environment and nothing from the installing shell", () => {
  process.env.ANTHROPIC_API_KEY = "sk-test";
  try {
    const { host, unit, calls, printed } = linuxHost();
    host.env.ANTHROPIC_API_KEY = "sk-test";
    expect(systemd.install(host, { port: 14151, workspace: "/home/alice/work", home: "/home/alice/.desk" }, false)).toBe(0);
    // The folder is named, so moving the service to another one is never silent.
    expect(printed).toEqual(["desk: the service runs desk on 127.0.0.1:14151 with its data in /home/alice/.desk, and starts again after a reboot"]);
    const text = readFileSync(unit, "utf8");
    expect(text).toContain("ExecStart=/home/alice/.local/bin/desk --port 14151 --workspace /home/alice/work\n");
    expect(text).toContain("Restart=on-failure\n");
    expect(text).toContain("Environment=DESK_NO_OPEN=1\nEnvironment=DESK_SERVICE=1\nEnvironment=PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin\n");
    // The data folder is pinned, so the service never falls back to another one.
    expect(text).toContain("Environment=DESK_HOME=/home/alice/.desk\n");
    expect(text).not.toContain("sk-test");
    expect(text).not.toContain("ANTHROPIC");
    expect(calls).toEqual([
      "/usr/bin/systemctl --user show-environment",
      "/usr/bin/loginctl show-user alice --property=Linger",
      "/usr/bin/systemctl --user daemon-reload",
      "/usr/bin/systemctl --user enable --now desk.service",
    ]);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test("the unit goes under XDG_CONFIG_HOME, or ~/.config without it", () => {
  expect(systemd.unitPath({ HOME: "/h", XDG_CONFIG_HOME: "/x" })).toBe("/x/systemd/user/desk.service");
  expect(systemd.unitPath({ HOME: "/h" })).toBe("/h/.config/systemd/user/desk.service");
});

test("with linger off it prints the root line, exits 4 and writes nothing", () => {
  const { host, unit, calls, printed } = linuxHost({ "loginctl show-user": { stdout: "Linger=no\n" } });
  expect(systemd.install(host, { port: 14151, home: "/home/alice/.desk" }, false)).toBe(4);
  expect(printed.join("\n")).toContain("\n  sudo loginctl enable-linger alice");
  expect(existsSync(unit)).toBe(false);
  expect(calls.filter((call) => call.includes("systemctl"))).toEqual(["/usr/bin/systemctl --user show-environment"]);
});

test("installing again rewrites the unit and restarts the service", () => {
  const fake = linuxHost();
  systemd.install(fake.host, { port: 14151, home: "/home/alice/.desk" }, false);
  fake.calls.length = 0;
  expect(systemd.install(fake.host, { port: 14152, workspace: "/srv/work", home: "/home/alice/.desk" }, true)).toBe(0);
  expect(readFileSync(fake.unit, "utf8")).toContain("--port 14152 --workspace /srv/work\n");
  expect(fake.calls.slice(2)).toEqual([
    "/usr/bin/systemctl --user daemon-reload",
    "/usr/bin/systemctl --user enable --now desk.service",
    "/usr/bin/systemctl --user restart desk.service",
  ]);
});

test("a failing systemctl is reported with its words", () => {
  const { host, printed } = linuxHost({ "enable --now": { code: 1, stderr: "Failed to connect to bus\n" } });
  expect(systemd.install(host, { port: 14151, home: "/home/alice/.desk" }, false)).toBe(1);
  expect(printed).toEqual(["desk: systemctl --user enable --now desk.service failed: Failed to connect to bus"]);
});

test("status reads the port from the unit and asks systemd whether it runs", () => {
  const fake = linuxHost({ "is-active": { code: 0 } });
  expect(systemd.status(fake.host)).toEqual({ installed: false, running: false, port: null, linger: true });
  systemd.install(fake.host, { port: 14151, home: "/home/alice/.desk" }, false);
  expect(systemd.status(fake.host)).toEqual({ installed: true, running: true, port: 14151, linger: true });
});

test("uninstall stops the service and removes the unit", () => {
  const fake = linuxHost();
  systemd.install(fake.host, { port: 14151, home: "/home/alice/.desk" }, false);
  fake.calls.length = 0;
  expect(systemd.uninstall(fake.host)).toBe(0);
  expect(existsSync(fake.unit)).toBe(false);
  expect(fake.calls).toEqual([
    "/usr/bin/systemctl --user show-environment",
    "/usr/bin/systemctl --user disable --now desk.service",
    "/usr/bin/systemctl --user daemon-reload",
  ]);
  expect(systemd.uninstall(fake.host)).toBe(0);
  expect(fake.printed.at(-1)).toBe("desk: no service is installed");
});

test("servedHome reads the pinned data folder back, and a unit from before the pin means ~/.desk", () => {
  const fake = linuxHost();
  expect(systemd.servedHome(fake.host)).toBeNull();
  systemd.install(fake.host, { port: 14151, home: "/srv/desk-release" }, false);
  expect(systemd.servedHome(fake.host)).toBe("/srv/desk-release");
  writeFileSync(fake.unit, "[Service]\nExecStart=/home/alice/.local/bin/desk --port 14151\n");
  expect(systemd.servedHome(fake.host)).toBe(join(fake.home, ".desk"));
});

const NO_USER_BUS = { "show-environment": { code: 1, stderr: "Failed to connect to bus: No such file or directory\n" } };

test("with no user bus it prints a system unit and the one sudo command, exits 4 and runs no sudo", () => {
  const { host, unit, calls, printed, home } = linuxHost({ ...NO_USER_BUS, "loginctl show-user": { stdout: "Linger=no\n" } });
  expect(systemd.install(host, { port: 14151, workspace: "/home/alice/work", home: `${home}/.desk` }, false)).toBe(4);
  const text = printed.join("\n");
  expect(text).toContain("no systemd user bus (Failed to connect to bus: No such file or directory)");
  expect(text).toContain("sudo sh -c 'cat > /etc/systemd/system/desk-alice.service <<\"EOF\"\n");
  expect(text).toContain("User=alice\n");
  expect(text).toContain(`Environment=DESK_HOME=${home}/.desk\n`);
  expect(text).toContain("ExecStart=/home/alice/.local/bin/desk --port 14151 --workspace /home/alice/work\n");
  expect(text).toContain("Restart=always\n");
  expect(text).toContain("WantedBy=multi-user.target\nEOF\nsystemctl daemon-reload && systemctl enable desk-alice.service && systemctl restart desk-alice.service'");
  expect(text).not.toContain("XDG_RUNTIME_DIR");
  expect(existsSync(unit)).toBe(false);
  expect(calls).toEqual(["/usr/bin/systemctl --user show-environment", "/usr/bin/systemctl show --property=Version"]);
});

test("the printed command writes exactly the system unit", () => {
  const { host, printed, home } = linuxHost(NO_USER_BUS);
  systemd.install(host, { port: 14151, home: join(home, ".desk") }, false);
  const command = printed[0]!.slice(printed[0]!.indexOf("sudo sh -c"));
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "desk-system-unit-")));
  homes.push(folder);
  // The same command, minus root and systemctl, writing into a temp folder.
  const harmless = command
    .replace("sudo sh -c", "/bin/sh -c")
    .replace("/etc/systemd/system/desk-alice.service", join(folder, "desk.service"))
    .replace(/systemctl daemon-reload.*'$/, "true'");
  const run = Bun.spawnSync(["/bin/sh", "-c", harmless]);
  expect(run.exitCode).toBe(0);
  const written = readFileSync(join(folder, "desk.service"), "utf8");
  expect(written).toBe(systemd.systemUnitText(host.execPath, { port: 14151, home: join(home, ".desk") }, "alice"));
});

test("with no user bus a home that would need escaping is refused", () => {
  const { host, printed } = linuxHost(NO_USER_BUS);
  expect(systemd.install(host, { port: 14151, home: "/home/al ice/.desk" }, false)).toBe(1);
  expect(printed).toEqual(['desk: can\'t put "/home/al ice/.desk" in a service file; use a path of letters, digits and . _ / + - only']);
});

const SYSTEM_UNIT_UP = {
  "show desk-alice.service": {
    stdout: "ExecStart={ path=/home/alice/.local/bin/desk ; argv[]=/home/alice/.local/bin/desk --port 14151 ; ignore_errors=no }\nUser=alice\nLoadState=loaded\nActiveState=active\n",
  },
};

test("with no user bus, status reads the system unit, and only one that runs as this user", () => {
  expect(systemd.status(linuxHost({ ...NO_USER_BUS, ...SYSTEM_UNIT_UP }).host)).toEqual({ installed: true, running: true, port: 14151, linger: null });
  const missing = { "show desk-alice.service": { stdout: "User=\nLoadState=not-found\nActiveState=inactive\n" } };
  expect(systemd.status(linuxHost({ ...NO_USER_BUS, ...missing }).host)).toEqual({ installed: false, running: false, port: null, linger: null });
  const someoneElses = { "show desk-alice.service": { stdout: SYSTEM_UNIT_UP["show desk-alice.service"].stdout.replace("User=alice", "User=bob") } };
  expect(systemd.status(linuxHost({ ...NO_USER_BUS, ...someoneElses }).host).installed).toBe(false);
});

test("with no user bus, restart and uninstall print the sudo command and run none", () => {
  const fake = linuxHost({ ...NO_USER_BUS, ...SYSTEM_UNIT_UP });
  expect(systemd.restart(fake.host)).toBe(1);
  expect(fake.printed.at(-1)).toContain("\n  sudo systemctl restart desk-alice.service");
  expect(systemd.uninstall(fake.host)).toBe(4);
  expect(fake.printed.at(-1)).toContain("\n  sudo sh -c 'systemctl disable --now desk-alice.service && rm /etc/systemd/system/desk-alice.service && systemctl daemon-reload'");
  expect(fake.calls.filter((call) => call.includes("restart") || call.includes("disable"))).toEqual([]);
  const gone = linuxHost({ ...NO_USER_BUS, "show desk-alice.service": { stdout: "LoadState=not-found\n" } });
  expect(systemd.uninstall(gone.host)).toBe(0);
  expect(gone.printed).toEqual(["desk: no service is installed"]);
});

// systemd's own words where it isn't PID 1 (containers, WSL without systemd).
const NOT_BOOTED = { "show --property=Version": { code: 1, stderr: "System has not been booted with systemd as init system (PID 1). Can't operate.\nFailed to connect to bus: Host is down\n" } };
// runCommand's answer when /usr/bin/systemctl isn't there (NixOS, Alpine).
const NO_SYSTEMCTL = { "show-environment": { code: 127, stderr: "ENOENT: no such file or directory, posix_spawn '/usr/bin/systemctl'" } };

test("where systemd doesn't run the machine, install says desk service needs it and prints nothing to paste", () => {
  const container = linuxHost({ ...NO_USER_BUS, ...NOT_BOOTED });
  expect(systemd.install(container.host, { port: 14151, home: "/home/alice/.desk" }, false)).toBe(1);
  expect(container.printed).toEqual([
    "desk: desk service needs systemd, and it doesn't run this machine (System has not been booted with systemd as init system (PID 1). Can't operate.). Run `desk` to start desk by hand instead.",
  ]);
  const noSystemctl = linuxHost(NO_SYSTEMCTL);
  expect(systemd.install(noSystemctl.host, { port: 14151, home: "/home/alice/.desk" }, false)).toBe(1);
  expect(noSystemctl.printed).toEqual(["desk: desk service needs systemd, and it doesn't run this machine (there is no /usr/bin/systemctl). Run `desk` to start desk by hand instead."]);
  expect(noSystemctl.calls).toEqual(["/usr/bin/systemctl --user show-environment"]);
  for (const fake of [container, noSystemctl]) {
    expect(existsSync(fake.unit)).toBe(false);
    expect(systemd.status(fake.host).installed).toBe(false);
  }
});

// systemd's words in a shell with no XDG_RUNTIME_DIR (sudo -iu, su -, cron), where the user manager still runs.
const NO_RUNTIME_DIR = {
  "--user show-environment": {
    code: 1,
    stderr: "Failed to connect to bus: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined (consider using --machine=<user>@.host --user to connect to bus of other user)\n",
  },
  "show desk-alice.service": { stdout: "LoadState=not-found\n" },
};

test("a user unit stays installed in a shell that can't reach the user manager, and desk leaves it alone", () => {
  const before = linuxHost();
  systemd.install(before.host, { port: 14151, home: "/home/alice/.desk" }, false);
  const later = linuxHost(NO_RUNTIME_DIR);
  later.host.env = { ...before.host.env, XDG_RUNTIME_DIR: undefined };
  expect(systemd.status(later.host)).toEqual({ installed: true, running: false, port: 14151, linger: true });
  expect(systemd.restart(later.host)).toBe(1);
  expect(systemd.uninstall(later.host)).toBe(1);
  expect(systemd.install(later.host, { port: 14151, home: "/home/alice/.desk" }, true)).toBe(1);
  expect(existsSync(before.unit)).toBe(true);
  const said = (action: string) =>
    `desk: your desk service is installed (${before.unit}), but this shell can't reach your user manager to ${action} it (${NO_RUNTIME_DIR["--user show-environment"].stderr.trim()}).\n` +
    "Run `export XDG_RUNTIME_DIR=/run/user/501` and try again, or log in over SSH as alice.";
  expect(later.printed).toEqual([said("restart"), said("remove"), said("reinstall")]);
  expect(later.calls.filter((call) => /restart|disable|daemon-reload|enable/.test(call))).toEqual([]);
});

test("with no user bus and no XDG_RUNTIME_DIR, install names the export before the system unit", () => {
  const { host, printed } = linuxHost(NO_USER_BUS);
  host.env.XDG_RUNTIME_DIR = undefined;
  expect(systemd.install(host, { port: 14151, home: "/home/alice/.desk" }, false)).toBe(4);
  expect(printed[0]).toStartWith(
    "desk: this shell's XDG_RUNTIME_DIR is unset, not /run/user/501, as under sudo -iu or su -. " +
      "If your user manager runs, `export XDG_RUNTIME_DIR=/run/user/501` and installing again gives a user service, with no root. Failing that:\n" +
      "desk: this machine has no systemd user bus (",
  );
  expect(printed[0]).toContain("sudo sh -c 'cat > /etc/systemd/system/desk-alice.service");
});

test("each account's system unit has its own name, so installing never overwrites another account's", () => {
  // bob's desk already runs from the system manager on this shared box.
  const bobs = "ExecStart={ argv[]=/home/bob/.local/bin/desk --port 4141 ; }\nUser=bob\nLoadState=loaded\nActiveState=active\n";
  const fake = linuxHost({ ...NO_USER_BUS, "show desk-bob.service": { stdout: bobs }, "show desk.service": { stdout: bobs } });
  expect(systemd.status(fake.host).installed).toBe(false);
  expect(fake.calls).toContain("/usr/bin/systemctl show desk-alice.service --property=LoadState,ActiveState,User,ExecStart");
  expect(systemd.install(fake.host, { port: 4336, home: "/home/alice/.desk" }, false)).toBe(4);
  const text = fake.printed.join("\n");
  expect(text).toContain("cat > /etc/systemd/system/desk-alice.service <<");
  expect(text).toContain("systemctl enable desk-alice.service && systemctl restart desk-alice.service'");
  expect(text).not.toMatch(/desk\.service|desk-bob/);
});

test("with no user bus, servedHome reads the system unit's pinned data folder", () => {
  const environment = "Environment=DESK_HOME=/srv/desk-release DESK_NO_OPEN=1 DESK_SERVICE=1 PATH=/usr/local/bin:/usr/bin\n";
  const fake = linuxHost({ ...NO_USER_BUS, "--property=Environment": { stdout: environment } });
  expect(systemd.servedHome(fake.host)).toBe("/srv/desk-release");
  expect(fake.calls).toContain("/usr/bin/systemctl show desk-alice.service --property=Environment");
  const none = linuxHost({ ...NO_USER_BUS, "--property=Environment": { stdout: "Environment=\n" } });
  expect(systemd.servedHome(none.host)).toBeNull();
});
