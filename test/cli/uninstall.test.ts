// `desk uninstall` on a fake Mac: the service runner records launchctl
// instead of running it, and the owner's home, the binary and the data are
// all inside one temp folder, so no test touches the real
// ~/Library/LaunchAgents, ~/.local/bin or ~/.desk, and no test ever hands
// runUninstall a real folder to delete.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "../../src/cli/args.ts";
import { browsersFolder } from "../../src/browser/install.ts";
import { runUninstall } from "../../src/cli/uninstall.ts";
import { linkSocketPath, serveLinkSocket } from "../../src/http/link.ts";
import { unitPath } from "../../src/service/systemd.ts";
import { fakeHost } from "../service/host.ts";
import { runDesk, tempHome } from "./run.ts";

const folders: string[] = [];
const savedHome = process.env.HOME;
const savedCache = process.env.XDG_CACHE_HOME;
// Uninstall removes the browsers folder under HOME, so no test may see the real one.
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "dk-home-")));
  delete process.env.XDG_CACHE_HOME;
  folders.push(process.env.HOME);
});
afterAll(() => {
  process.env.HOME = savedHome;
  if (savedCache !== undefined) process.env.XDG_CACHE_HOME = savedCache;
  folders.forEach((folder) => rmSync(folder, { recursive: true, force: true }));
});

// A Mac with desk installed: the owner's home with the agent's plist in it,
// the binary and the data folder.
function installedMac() {
  const fake = fakeHost("darwin");
  // Short, because a unix socket path must fit in about 100 bytes.
  const base = realpathSync(mkdtempSync(join(tmpdir(), "dk-")));
  folders.push(fake.home, base);
  const home = join(base, "home");
  const plist = join(home, "Library", "LaunchAgents", "dev.desk.plist");
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plist, "<plist/>");
  fake.host.env.HOME = home;
  fake.host.execPath = join(base, "desk");
  writeFileSync(fake.host.execPath, "the binary");
  const data = join(base, "data");
  mkdirSync(data);
  writeFileSync(join(data, "desk.db"), "");
  return { ...fake, base, home, plist, data };
}

// From sudo -iu or su - there is no XDG_RUNTIME_DIR, so systemctl --user can't reach the manager running desk.
test("on Linux, a user service this shell can't reach keeps the binary and its unit", async () => {
  const noRuntimeDir = { "show-environment": { code: 1, stderr: "Failed to connect to bus: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined\n" } };
  const fake = fakeHost("linux", noRuntimeDir);
  const base = realpathSync(mkdtempSync(join(tmpdir(), "dk-")));
  folders.push(fake.home, base);
  const unit = unitPath(fake.host.env);
  mkdirSync(dirname(unit), { recursive: true });
  writeFileSync(unit, `ExecStart=${join(base, "desk")} --port 4999\n`);
  fake.host.execPath = join(base, "desk");
  writeFileSync(fake.host.execPath, "the binary");
  expect(await runUninstall({ home: join(base, "data"), data: false, port: 4999 }, fake.host, () => expect.unreachable())).toBe(1);
  expect(existsSync(fake.host.execPath)).toBe(true);
  expect(existsSync(unit)).toBe(true);
  expect(fake.printed.join("\n")).toContain("`export XDG_RUNTIME_DIR=/run/user/501`");
});

test("with no data folder, uninstall doesn't claim to have kept data there", async () => {
  const mac = installedMac();
  rmSync(mac.data, { recursive: true });
  expect(await runUninstall({ home: mac.data, data: false, port: 4999 }, mac.host, () => expect.unreachable())).toBe(0);
  expect(mac.printed.at(-1)).toStartWith(`desk: ${mac.data} doesn't exist, so there was no data to keep; rewind's snapshots stay in `);
  expect(mac.printed.at(-1)).not.toContain("kept your data");
});

test("uninstall also removes desk.previous and any swap left half done by desk update", async () => {
  const mac = installedMac();
  const leftovers = ["desk.previous", ".desk.swapping", ".desk.previous.swapping"].map((name) => join(mac.base, name));
  leftovers.forEach((path) => writeFileSync(path, "an older binary"));
  expect(await runUninstall({ home: mac.data, data: false, port: 4999 }, mac.host, () => expect.unreachable())).toBe(0);
  expect([mac.host.execPath, ...leftovers].filter((path) => existsSync(path))).toEqual([]);
  for (const path of leftovers) expect(mac.printed).toContain(`desk: removed ${path}`);
});

test("uninstall stops and removes the service and the binary, and names the data it kept", async () => {
  const mac = installedMac();
  expect(await runUninstall({ home: mac.data, data: false, port: 4999 }, mac.host, () => expect.unreachable())).toBe(0);
  expect(mac.calls).toEqual(["/bin/launchctl bootout gui/501/dev.desk"]);
  expect([existsSync(mac.plist), existsSync(mac.host.execPath), existsSync(mac.data)]).toEqual([false, false, true]);
  expect(mac.printed).toContain(`desk: removed ${mac.host.execPath}`);
  expect(mac.printed.at(-1)).toStartWith(`desk: kept your data in ${mac.data}, and rewind's snapshots stay in `);

  // From a checkout desk runs as bun itself, which stays.
  const checkout = installedMac();
  checkout.host.compiled = false;
  expect(await runUninstall({ home: checkout.data, data: false, port: 4999 }, checkout.host)).toBe(0);
  expect(existsSync(checkout.host.execPath)).toBe(true);
});

test("--data asks first, and any answer but delete changes nothing", async () => {
  const kept = installedMac();
  const asked: string[] = [];
  const answerYes = (question: string) => {
    asked.push(question);
    return "yes";
  };
  expect(await runUninstall({ home: kept.data, data: true, port: 4999 }, kept.host, answerYes)).toBe(1);
  expect(asked).toEqual([`This also deletes ${kept.data}: every thread, setting and saved key. Type delete to go on:`]);
  expect(kept.printed).toEqual(["desk: nothing changed. To keep your data, run desk uninstall without --data."]);
  expect(kept.calls).toEqual([]);
  expect([existsSync(kept.plist), existsSync(kept.host.execPath), existsSync(kept.data)]).toEqual([true, true, true]);

  const deleted = installedMac();
  expect(await runUninstall({ home: deleted.data, data: true, port: 4999 }, deleted.host, () => "delete")).toBe(0);
  expect([existsSync(deleted.plist), existsSync(deleted.host.execPath), existsSync(deleted.data)]).toEqual([false, false, false]);
  expect(deleted.printed.at(-1)).toStartWith(`desk: deleted ${deleted.data}; rewind's snapshots stay in `);
});

test("--data never deletes a folder that holds your home, nor one a hand-started desk holds", async () => {
  const mac = installedMac();
  for (const folder of [mac.base, mac.home]) {
    // As if DESK_HOME had named it, so desk.db is there.
    writeFileSync(join(folder, "desk.db"), "");
    expect(await runUninstall({ home: folder, data: true, port: 4999 }, mac.host, () => expect.unreachable())).toBe(1);
    expect(mac.printed.at(-1)).toBe(`desk: nothing changed: ${folder} holds your home folder, so desk won't delete it`);
  }
  expect(mac.calls).toEqual([]);
  expect(existsSync(mac.plist)).toBe(true);

  // The binary stays, so the owner can stop that desk and run this again.
  const running = installedMac();
  const socket = serveLinkSocket(linkSocketPath(running.data), () => "a-link");
  const uninstalling = runUninstall({ home: running.data, data: true, port: 4999 }, running.host, () => "delete");
  expect(await uninstalling.finally(() => socket.stop(true))).toBe(1);
  expect(running.printed.at(-1)).toBe(`desk: a desk you started by hand holds ${running.data}; stop it first, then run desk uninstall --data again`);
  expect([existsSync(running.plist), existsSync(running.host.execPath), existsSync(running.data)]).toEqual([false, true, true]);
});

// On macOS's case-insensitive disk these name the home folder too.
test.if(process.platform === "darwin")("--data knows your home folder by its other macOS spellings", async () => {
  const mac = installedMac();
  writeFileSync(join(mac.home, "desk.db"), "");
  for (const folder of [join(mac.base, "HOME"), `/System/Volumes/Data${mac.home}`]) {
    expect(await runUninstall({ home: folder, data: true, port: 4999 }, mac.host, () => expect.unreachable())).toBe(1);
    expect(mac.printed.at(-1)).toBe(`desk: nothing changed: ${folder} holds your home folder, so desk won't delete it`);
  }
  expect([existsSync(join(mac.home, "desk.db")), existsSync(mac.plist)]).toEqual([true, true]);
});

test("--data never deletes a folder without desk.db in it, nor a file", async () => {
  const mac = installedMac();
  const documents = join(mac.base, "Documents");
  mkdirSync(documents);
  for (const folder of [documents, mac.host.execPath, join(mac.base, "missing")]) {
    expect(await runUninstall({ home: folder, data: true, port: 4999 }, mac.host, () => expect.unreachable())).toBe(1);
    expect(mac.printed.at(-1)).toBe(`desk: nothing changed: ${folder} has no desk.db, so it isn't desk's data folder`);
  }
  expect(mac.calls).toEqual([]);
  expect([existsSync(documents), existsSync(mac.host.execPath), existsSync(mac.plist)]).toEqual([true, true, true]);
});

test("desk uninstall keeps the data, and --data with nobody to type delete changes nothing", () => {
  expect(parseArgs(["uninstall", "--data"])).toEqual({ action: "uninstall", data: true });
  expect(parseArgs(["link", "--data"])).toBe("--data goes only with uninstall");
  const { base, env } = tempHome();
  mkdirSync(env.DESK_HOME!);
  writeFileSync(join(env.DESK_HOME!, "desk.db"), "");
  const withData = runDesk(["uninstall", "--data"], env);
  const plain = runDesk(["uninstall"], env);
  const kept = existsSync(env.DESK_HOME!);
  rmSync(base, { recursive: true, force: true });
  expect(withData.code).toBe(1);
  expect(withData.stdout).toEndWith("Type delete to go on: desk: nothing changed. To keep your data, run desk uninstall without --data.\n");
  expect(plain.code).toBe(0);
  expect(plain.stdout).toStartWith("desk: no service is installed\n");
  expect(plain.stdout).toContain(`desk: kept your data in ${env.DESK_HOME}`);
  expect(kept).toBe(true);
});

test("uninstall removes the browsers folder, even when the data stays", async () => {
  const mac = installedMac();
  mkdirSync(join(browsersFolder(), "chromium-headless-shell-1"), { recursive: true });
  expect(await runUninstall({ home: mac.data, data: false, port: 4999 }, mac.host)).toBe(0);
  expect([existsSync(browsersFolder()), existsSync(mac.data)]).toEqual([false, true]);
  expect(mac.printed).toContain(`desk: removed the browser in ${browsersFolder()}`);
});

test("a refused uninstall leaves the browsers folder", async () => {
  const mac = installedMac();
  mkdirSync(browsersFolder(), { recursive: true });
  expect(await runUninstall({ home: mac.data, data: true, port: 4999 }, mac.host, () => "no")).toBe(1);
  expect(existsSync(browsersFolder())).toBe(true);
});
