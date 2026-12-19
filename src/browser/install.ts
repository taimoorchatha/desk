// Installs the pinned Chromium headless shell for the browser tools
// (browser.md, "Install"). desk downloads it itself, not Playwright: Playwright's
// installer runs a helper file that isn't inside desk's binary, and it checks no
// checksum. Only the owner starts this, from Settings → Browser.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { browsersFolder } from "../sandbox/index.ts";
import { extractZip } from "./unzip.ts";

// Kept in step with node_modules/playwright-core/browsers.json by a test.
export const CHROMIUM_REVISION = "1260";
export const CHROMIUM_VERSION = "161.0.8219.4";

export interface Pin {
  platform: string;
  url: string;
  size: number;
  sha256: string;
}

const BUCKET = `https://storage.googleapis.com/chrome-for-testing-public/${CHROMIUM_VERSION}`;

function pinFor(platform: string, size: number, sha256: string): Pin {
  const url = `${BUCKET}/${platform}/chrome-headless-shell-${platform}.zip`;
  return { platform, url, size, sha256 };
}

export const PINS: Record<string, Pin> = {
  "darwin-arm64": pinFor("mac-arm64", 107_967_426, "e83e1a940a6cda44cdc72a07c85da0452997723018761cf560de28cb7d3535c7"),
  "darwin-x64": pinFor("mac-x64", 115_141_120, "92462e2436870bcefffb92ddcfc02d3f6132cd121761d48aa97819ba984b321a"),
  "linux-x64": pinFor("linux64", 138_014_538, "5a72bbd73f9031eaca95a604d8e0c2a88286bf35109f2036928ca28c0152a430"),
  "linux-arm64": pinFor("linux-arm64", 133_992_474, "92677b97e77ff53aea4b4711b03521179adb880d199b90ba0b838e17273ec5e9"),
};

const MARKER = ".desk-installed";

export interface Progress {
  received: number;
  total: number;
}

export interface InstallOptions {
  fetch?: typeof fetch;
  pin?: Pin;
}

export function currentPin(): Pin | undefined {
  return PINS[`${process.platform}-${process.arch}`];
}

// The sandbox's own answer, so Chromium is installed exactly where the
// browser policy lets it be read (a relative XDG_CACHE_HOME once split them).
export { browsersFolder };

function installFolder(): string {
  return join(browsersFolder(), `chromium-headless-shell-${CHROMIUM_REVISION}`);
}

export function installed(): boolean {
  return existsSync(join(installFolder(), MARKER));
}

export function chromiumPath(pin: Pin | undefined = currentPin()): string | undefined {
  if (!pin || !installed()) return undefined;
  const folder = `chrome-headless-shell-${pin.platform}`;
  return join(installFolder(), folder, "chrome-headless-shell");
}

export function remove(): void {
  rmSync(installFolder(), { recursive: true, force: true });
}

// Anything a cut-off install left, and a final folder without its marker.
function cleanLeftovers(): void {
  for (const name of readdirSync(browsersFolder())) {
    const isLeftover = name.startsWith(".download-") || name.startsWith(".partial-");
    if (isLeftover) rmSync(join(browsersFolder(), name), { recursive: true, force: true });
  }
  if (!installed()) remove();
}

// Writes the body to `path` and returns its SHA-256, while it streams.
async function download(response: Response, path: string, pin: Pin, onProgress: (progress: Progress) => void): Promise<string> {
  if (!response.ok || !response.body) throw new Error(`download failed: HTTP ${response.status}`);
  const hash = createHash("sha256");
  const fd = openSync(path, "wx");
  let received = 0;
  try {
    for await (const chunk of response.body) {
      received += chunk.length;
      if (received > pin.size) throw new Error("download is larger than expected");
      hash.update(chunk);
      writeSync(fd, chunk);
      onProgress({ received, total: pin.size });
    }
  } finally {
    closeSync(fd);
  }
  if (received !== pin.size) throw new Error(`download is cut off: ${received} of ${pin.size} bytes`);
  return hash.digest("hex");
}

async function runInstall(onProgress: (progress: Progress) => void, options: InstallOptions): Promise<void> {
  const pin = options.pin ?? currentPin();
  if (!pin) throw new Error(`no Chromium build is pinned for ${process.platform}-${process.arch}`);
  mkdirSync(browsersFolder(), { recursive: true });
  cleanLeftovers();
  if (installed()) return;

  const id = randomBytes(6).toString("hex");
  const zipPath = join(browsersFolder(), `.download-${id}.zip`);
  const partial = join(browsersFolder(), `.partial-${id}`);
  try {
    const response = await (options.fetch ?? fetch)(pin.url);
    const sha256 = await download(response, zipPath, pin, onProgress);
    if (sha256 !== pin.sha256) throw new Error("download does not match the pinned SHA-256");
    extractZip(zipPath, partial);
    const binary = join(partial, `chrome-headless-shell-${pin.platform}`, "chrome-headless-shell");
    chmodSync(binary, 0o755);
    renameSync(partial, installFolder());
    // Last, so a half-finished install is never used.
    writeFileSync(join(installFolder(), MARKER), `${CHROMIUM_VERSION}\n`);
  } finally {
    rmSync(zipPath, { force: true });
    rmSync(partial, { recursive: true, force: true });
  }
}

// A second press joins the install already running, so its cleanup can't
// delete the first one's download.
let running: Promise<void> | undefined;

export function install(onProgress: (progress: Progress) => void, options: InstallOptions = {}): Promise<void> {
  if (running) return running;
  running = runInstall(onProgress, options).finally(() => {
    running = undefined;
  });
  return running;
}
