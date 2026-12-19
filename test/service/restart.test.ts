import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { restartService } from "../../src/service/index.ts";
import { plistPath } from "../../src/service/launchd.ts";
import { unitPath } from "../../src/service/systemd.ts";
import { fakeHost, LINGER_ON } from "./host.ts";

const homes: string[] = [];
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

function installed(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "unit");
}

test("with no service installed, nothing is restarted", () => {
  for (const platform of ["darwin", "linux"]) {
    const { home, host, calls } = fakeHost(platform, LINGER_ON);
    homes.push(home);
    expect(restartService(host)).toBe("none");
    expect(calls.some((call) => call.includes("restart") || call.includes("kickstart"))).toBe(false);
  }
});

test("macOS restarts the launchd agent in place, leaving its plist as it was", () => {
  const { home, host, calls } = fakeHost("darwin");
  homes.push(home);
  installed(plistPath(host.env));
  expect(restartService(host)).toBe("restarted");
  expect(calls).toContain("/bin/launchctl kickstart -k gui/501/dev.desk");
  expect(calls.some((call) => call.includes("bootstrap") || call.includes("bootout"))).toBe(false);
});

test("Linux restarts the systemd unit without rewriting it", () => {
  const { home, host, calls } = fakeHost("linux", LINGER_ON);
  homes.push(home);
  installed(unitPath(host.env));
  expect(restartService(host)).toBe("restarted");
  expect(calls).toContain("/usr/bin/systemctl --user restart desk.service");
  expect(calls.some((call) => call.includes("daemon-reload"))).toBe(false);
});

test("a restart that fails says why", () => {
  const { home, host, printed } = fakeHost("linux", { ...LINGER_ON, "systemctl --user restart": { code: 1, stderr: "no bus" } });
  homes.push(home);
  installed(unitPath(host.env));
  expect(restartService(host)).toBe("failed");
  expect(printed).toContain("desk: systemctl --user restart desk.service failed: no bus");
});
