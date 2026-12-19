// The browser check reads the browsers folder under a fake HOME, and takes
// ldd's answer as an argument, so no test downloads or runs Chromium.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHROMIUM_REVISION, CHROMIUM_VERSION, browsersFolder } from "../../src/browser/install.ts";
import { checkBrowser, lddInSandbox, usesT64Names } from "../../src/cli/doctor-browser.ts";
import { doctor } from "../../src/cli/doctor.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";

const savedHome = process.env.HOME;
const savedCache = process.env.XDG_CACHE_HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-doctor-browser-"));
  process.env.HOME = home;
  delete process.env.XDG_CACHE_HOME;
});
afterEach(() => {
  process.env.HOME = savedHome;
  if (savedCache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = savedCache;
  rmSync(home, { recursive: true, force: true });
});

function installChromium() {
  const folder = join(browsersFolder(), `chromium-headless-shell-${CHROMIUM_REVISION}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, ".desk-installed"), `${CHROMIUM_VERSION}\n`);
}

const neverRun = async (): Promise<string> => expect.unreachable();
const answering = (output: string) => async () => output;

test("without Chromium the check passes and says the browser tools are off", async () => {
  expect(await checkBrowser(neverRun, "linux")).toEqual({
    name: "browser",
    ok: true,
    detail: "not installed, so the browser tools are off; install it in Settings, Browser",
  });
});

test("with Chromium installed it names the version, and off Linux runs no ldd", async () => {
  installChromium();
  expect(await checkBrowser(neverRun, "darwin")).toEqual({ name: "browser", ok: true, detail: `Chromium ${CHROMIUM_VERSION} is installed` });
  const complete = "\tlibnss3.so => /usr/lib/libnss3.so (0x1)\n\tlibc.so.6 => /lib/libc.so.6 (0x2)\n";
  expect((await checkBrowser(answering(complete), "linux")).detail).toBe(`Chromium ${CHROMIUM_VERSION} is installed, with all its libraries`);
});

test("on Linux the missing libraries are listed with the apt line to run", async () => {
  installChromium();
  const ldd = "\tlibnss3.so => not found\n\tlibgbm.so.1 => not found\n\tlibxkbcommon.so.0 => not found\n\tlibc.so.6 => /lib/libc.so.6 (0x2)\n\tlibodd.so.9 => not found\n";
  const check = await checkBrowser(answering(ldd), "linux");
  expect(check.ok).toBe(false);
  expect(check.detail).toContain("these libraries are missing: libnss3.so, libgbm.so.1, libxkbcommon.so.0, libodd.so.9");
  expect(check.fix).toBe("run `sudo apt install libgbm1 libnss3 libxkbcommon0`.");

  const onlyUnknown = await checkBrowser(answering("\tlibodd.so.9 => not found\n"), "linux");
  expect(onlyUnknown).toMatchObject({ ok: false, fix: "install the packages that provide them." });
});

test("a failing ldd doesn't fail the check", async () => {
  installChromium();
  const failing = async (): Promise<string> => {
    throw new Error("ldd: not found");
  };
  const check = await checkBrowser(failing, "linux");
  expect(check).toMatchObject({ ok: true, detail: `Chromium ${CHROMIUM_VERSION} is installed; its libraries couldn't be checked just now` });
});

test("an ldd that listed nothing is not reported as all libraries present", async () => {
  installChromium();
  const check = await checkBrowser(answering(""), "linux");
  expect(check).toMatchObject({ ok: true, detail: `Chromium ${CHROMIUM_VERSION} is installed; its libraries couldn't be checked just now` });
});

test("the apt line uses t64 names on Ubuntu 24.04 and the old names on 22.04", async () => {
  installChromium();
  const ldd = "\tlibasound.so.2 => not found\n\tlibnss3.so => not found\n";
  const ubuntu = (version: string) => () => `NAME="Ubuntu"\nVERSION_ID="${version}"\nID=ubuntu\nID_LIKE=debian\n`;
  expect((await checkBrowser(answering(ldd), "linux", ubuntu("24.04"))).fix).toBe("run `sudo apt install libasound2t64 libnss3`.");
  expect((await checkBrowser(answering(ldd), "linux", ubuntu("22.04"))).fix).toBe("run `sudo apt install libasound2 libnss3`.");
});

test("usesT64Names knows the releases that renamed their packages", () => {
  expect(usesT64Names('ID=debian\nVERSION_ID="13"\n')).toBe(true);
  expect(usesT64Names('ID=debian\nVERSION_ID="12"\n')).toBe(false);
  expect(usesT64Names('ID=ubuntu\nVERSION_ID="26.04"\n')).toBe(true);
  expect(usesT64Names("")).toBe(false);
});

test("doctor includes the browser line", async () => {
  const checks = await doctor({ connection: null, home: join(home, "desk-home"), port: 0 });
  expect(checks.map((check) => check.name)).toContain("browser");
});

// Skipped on macOS, where there is no ldd.
test.if(sandboxAvailable() === "bwrap" && existsSync("/usr/bin/ldd"))("ldd runs in the sandbox on a binary under /bin", async () => {
  expect(await lddInSandbox("/bin/sh")).toContain("libc");
});
