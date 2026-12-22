import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runService } from "../../src/service/index.ts";
import * as launchd from "../../src/service/launchd.ts";
import { freePort } from "../cli/run.ts";
import { fakeHost } from "./host.ts";

const homes: string[] = [];
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

function macHost(answers = {}) {
  const fake = fakeHost("darwin", answers);
  homes.push(fake.home);
  const plist = join(fake.home, "Library", "LaunchAgents", "dev.desk.plist");
  return { ...fake, plist };
}

test("the agent runs this binary, kept alive, with a fixed environment and no shell secrets", async () => {
  process.env.ANTHROPIC_API_KEY = "sk-test";
  try {
    const { host, plist, calls, home, printed } = macHost();
    host.env.ANTHROPIC_API_KEY = "sk-test";
    const port = freePort();
    expect(await runService("install", { port, workspace: "/Users/alice/work", json: false }, host)).toBe(0);
    const text = readFileSync(plist, "utf8");
    expect(text).toContain(`<string>/home/alice/.local/bin/desk</string>\n    <string>--port</string>\n    <string>${port}</string>\n`);
    expect(text).toContain("<string>--workspace</string>\n    <string>/Users/alice/work</string>\n");
    expect(text).toContain("<key>KeepAlive</key><true/>");
    expect(text).toContain("<key>DESK_NO_OPEN</key><string>1</string>\n    <key>DESK_SERVICE</key><string>1</string>\n");
    // Homebrew's folder on Apple Silicon, last: there the service finds rg, so search runs in the sandbox.
    expect(text).toContain("<key>PATH</key><string>/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin</string>\n");
    // With no DESK_HOME in the installing shell, the agent is pinned to ~/.desk.
    expect(text).toContain(`<key>DESK_HOME</key><string>${join(home, ".desk")}</string>\n`);
    expect(text).not.toContain("sk-test");
    expect(text).not.toContain("ANTHROPIC");
    expect(calls).toEqual([`/bin/launchctl bootstrap gui/501 ${plist}`]);
    // The folder is named, so moving the service to another one is never silent.
    expect(printed).toEqual([`desk: the service runs desk on 127.0.0.1:${port} with its data in ${join(home, ".desk")}, and launchd keeps it running`]);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test("the plist is one plutil accepts", () => {
  if (!existsSync("/usr/bin/plutil")) return;
  const { home } = macHost();
  const path = join(home, "check.plist");
  writeFileSync(path, launchd.plistText("/usr/local/bin/desk", { port: 14151, workspace: "/srv/w", home: "/srv/desk-data" }));
  const lint = Bun.spawnSync(["/usr/bin/plutil", "-lint", path]);
  expect(lint.stdout.toString()).toContain("OK");
});

test("installing again unloads the old agent, rewrites it and loads it", async () => {
  const fake = macHost({ "launchctl print": { stdout: "state = running\n" } });
  const port = freePort();
  await runService("install", { port, json: false }, fake.host);
  fake.calls.length = 0;
  expect(launchd.install(fake.host, { port: 14152, home: "/Users/alice/.desk" }, true)).toBe(0);
  expect(readFileSync(fake.plist, "utf8")).toContain("<string>14152</string>");
  expect(fake.calls).toEqual(["/bin/launchctl bootout gui/501/dev.desk", `/bin/launchctl bootstrap gui/501 ${fake.plist}`]);
  expect(launchd.status(fake.host)).toEqual({ installed: true, running: true, port: 14152, linger: null });
});

test("a failed bootstrap is reported, and uninstall unloads and removes the agent", () => {
  const failing = macHost({ bootstrap: { code: 5, stderr: "Bootstrap failed: 5: Input/output error\n" } });
  expect(launchd.install(failing.host, { port: 14151, home: "/Users/alice/.desk" }, false)).toBe(1);
  expect(failing.printed).toEqual(["desk: launchctl bootstrap gui/501 failed: Bootstrap failed: 5: Input/output error"]);
  const fake = macHost();
  launchd.install(fake.host, { port: 14151, home: "/Users/alice/.desk" }, false);
  fake.calls.length = 0;
  expect(launchd.uninstall(fake.host)).toBe(0);
  expect(existsSync(fake.plist)).toBe(false);
  expect(fake.calls).toEqual(["/bin/launchctl bootout gui/501/dev.desk"]);
  expect(launchd.status(fake.host)).toEqual({ installed: false, running: false, port: null, linger: null });
});

test("servedHome reads the pinned data folder back, and a plist from before the pin means ~/.desk", () => {
  const fake = macHost();
  expect(launchd.servedHome(fake.host)).toBeNull();
  launchd.install(fake.host, { port: 14151, home: "/Users/alice/desk-release" }, false);
  expect(launchd.servedHome(fake.host)).toBe("/Users/alice/desk-release");
  writeFileSync(fake.plist, launchd.plistText("/usr/local/bin/desk", { port: 14151, home: "/x" }).replace(/ *<key>DESK_HOME<\/key>.*\n/, ""));
  expect(launchd.servedHome(fake.host)).toBe(join(fake.home, ".desk"));
});
