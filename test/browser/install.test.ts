import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHROMIUM_REVISION, CHROMIUM_VERSION, PINS, type Pin, browsersFolder, chromiumPath, install, installed, remove } from "../../src/browser/install";
import { browserPolicy, defaultPolicy } from "../../src/sandbox/index";

const ZIP = readFileSync(join(import.meta.dir, "fixtures", "browser.zip"));
const PIN: Pin = {
  platform: "linux64",
  url: "https://example.test/browser.zip",
  size: ZIP.length,
  sha256: createHash("sha256").update(ZIP).digest("hex"),
};
const savedHome = process.env.HOME;
const savedCache = process.env.XDG_CACHE_HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-install-"));
  process.env.HOME = home;
  delete process.env.XDG_CACHE_HOME;
});
afterEach(() => {
  process.env.HOME = savedHome;
  if (savedCache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = savedCache;
  rmSync(home, { recursive: true, force: true });
});

const serving = (bytes: Buffer) => (async () => new Response(new Uint8Array(bytes))) as unknown as typeof fetch;

function cutOff(bytes: Uint8Array): typeof fetch {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 100));
      controller.error(new Error("connection lost"));
    },
  });
  return (async () => new Response(body)) as unknown as typeof fetch;
}

test("the fixture zip installs through a stub fetch, with the executable bit and the marker", async () => {
  const progress: number[] = [];
  expect(installed()).toBe(false);
  await install((p) => progress.push(p.received), { fetch: serving(ZIP), pin: PIN });
  expect(installed()).toBe(true);
  const binary = chromiumPath(PIN)!;
  expect(readFileSync(binary, "utf8")).toContain("chromium");
  expect(statSync(binary).mode & 0o111).not.toBe(0);
  expect(progress.at(-1)).toBe(ZIP.length);
  expect(readdirSync(browsersFolder())).toEqual([`chromium-headless-shell-${CHROMIUM_REVISION}`]);
});

test("a wrong hash is refused and leaves nothing behind", async () => {
  const tampered = Buffer.from(ZIP);
  tampered[0] = tampered[0]! ^ 0xff;
  const run = install(() => {}, { fetch: serving(tampered), pin: PIN });
  await expect(run).rejects.toThrow("SHA-256");
  expect(installed()).toBe(false);
  expect(readdirSync(browsersFolder())).toEqual([]);
});

test("a download larger than the pin is refused", async () => {
  const run = install(() => {}, { fetch: serving(Buffer.concat([ZIP, Buffer.from("x")])), pin: PIN });
  await expect(run).rejects.toThrow("larger");
  expect(readdirSync(browsersFolder())).toEqual([]);
});

test("a cut-off download leaves no folder, and the next try cleans up what a crash left", async () => {
  await expect(install(() => {}, { fetch: cutOff(ZIP), pin: PIN })).rejects.toThrow("connection lost");
  expect(readdirSync(browsersFolder())).toEqual([]);

  const root = browsersFolder();
  writeFileSync(join(root, ".download-dead.zip"), "half");
  mkdirSync(join(root, ".partial-dead"));
  mkdirSync(join(root, `chromium-headless-shell-${CHROMIUM_REVISION}`));
  await install(() => {}, { fetch: serving(ZIP), pin: PIN });
  expect(readdirSync(root)).toEqual([`chromium-headless-shell-${CHROMIUM_REVISION}`]);
  expect(installed()).toBe(true);
});

test("the marker is written last: a folder without it is not an install", async () => {
  mkdirSync(join(browsersFolder(), `chromium-headless-shell-${CHROMIUM_REVISION}`), { recursive: true });
  expect(installed()).toBe(false);
  expect(chromiumPath(PIN)).toBeUndefined();
});

test("remove deletes the install", async () => {
  await install(() => {}, { fetch: serving(ZIP), pin: PIN });
  remove();
  expect(installed()).toBe(false);
  expect(existsSync(browsersFolder())).toBe(true);
});

test("two presses at once share one download", async () => {
  let fetches = 0;
  const counting = (async () => (fetches++, new Response(new Uint8Array(ZIP)))) as unknown as typeof fetch;
  await Promise.all([install(() => {}, { fetch: counting, pin: PIN }), install(() => {}, { fetch: counting, pin: PIN })]);
  expect(fetches).toBe(1);
});

test("the pinned revision and version equal playwright-core's", () => {
  const file = join(import.meta.dir, "../../node_modules/playwright-core/browsers.json");
  const browsers = JSON.parse(readFileSync(file, "utf8")).browsers;
  const shell = browsers.find((b: { name: string }) => b.name === "chromium-headless-shell");
  expect(shell.revision).toBe(CHROMIUM_REVISION);
  expect(shell.browserVersion).toBe(CHROMIUM_VERSION);
});

test("every pin is an https address in the pinned version's folder, with a SHA-256", () => {
  for (const pin of Object.values(PINS)) {
    expect(pin.url).toBe(`https://storage.googleapis.com/chrome-for-testing-public/${CHROMIUM_VERSION}/${pin.platform}/chrome-headless-shell-${pin.platform}.zip`);
    expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
  }
});

test("Chromium installs where the browser's sandbox policy can read it", async () => {
  process.env.XDG_CACHE_HOME = "relative-cache";
  await install(() => {}, { fetch: serving(ZIP), pin: PIN });
  const workspace = join(home, "project");
  mkdirSync(workspace);
  const readable = browserPolicy(defaultPolicy(workspace, workspace, false), []).readable;
  expect(readable).toContain(realpathSync(browsersFolder()));
});
