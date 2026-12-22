import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  expect(calls.filter((call) => call.includes("systemctl"))).toEqual([]);
});

test("installing again rewrites the unit and restarts the service", () => {
  const fake = linuxHost();
  systemd.install(fake.host, { port: 14151, home: "/home/alice/.desk" }, false);
  fake.calls.length = 0;
  expect(systemd.install(fake.host, { port: 14152, workspace: "/srv/work", home: "/home/alice/.desk" }, true)).toBe(0);
  expect(readFileSync(fake.unit, "utf8")).toContain("--port 14152 --workspace /srv/work\n");
  expect(fake.calls.slice(1)).toEqual([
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
  expect(fake.calls).toEqual(["/usr/bin/systemctl --user disable --now desk.service", "/usr/bin/systemctl --user daemon-reload"]);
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
