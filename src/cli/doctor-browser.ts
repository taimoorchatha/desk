// doctor's browser check: whether Chromium is installed and, on Linux, whether
// the system has the libraries it links.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHROMIUM_VERSION, chromiumPath } from "../browser/install.ts";
import { browserPolicy, defaultPolicy, sandboxedSpawn } from "../sandbox/index.ts";
import type { Check } from "./doctor.ts";

// Debian and Ubuntu packages for the libraries the headless shell links, keyed
// by the library's name before ".so". These are the Ubuntu 22.04 and Debian 12
// names; newer releases use T64_PACKAGES for six of them.
const BROWSER_PACKAGES: Record<string, string> = {
  "libasound": "libasound2",
  "libatk-1.0": "libatk1.0-0",
  "libatk-bridge-2.0": "libatk-bridge2.0-0",
  "libatspi": "libatspi2.0-0",
  "libcairo": "libcairo2",
  "libcups": "libcups2",
  "libdbus-1": "libdbus-1-3",
  "libdrm": "libdrm2",
  "libexpat": "libexpat1",
  "libgbm": "libgbm1",
  "libglib-2.0": "libglib2.0-0",
  "libnspr4": "libnspr4",
  "libnss3": "libnss3",
  "libpango-1.0": "libpango-1.0-0",
  "libX11": "libx11-6",
  "libxcb": "libxcb1",
  "libXcomposite": "libxcomposite1",
  "libXdamage": "libxdamage1",
  "libXext": "libxext6",
  "libXfixes": "libxfixes3",
  "libxkbcommon": "libxkbcommon0",
  "libXrandr": "libxrandr2",
};

// Ubuntu 24.04 and later, and Debian 13 and later, renamed these with a t64
// suffix (Playwright's own table agrees). apt refuses the old names there:
// libasound2 is a virtual package with two providers.
const T64_PACKAGES: Record<string, string> = {
  "libasound": "libasound2t64",
  "libatk-1.0": "libatk1.0-0t64",
  "libatk-bridge-2.0": "libatk-bridge2.0-0t64",
  "libatspi": "libatspi2.0-0t64",
  "libcups": "libcups2t64",
  "libglib-2.0": "libglib2.0-0t64",
};

export function usesT64Names(osRelease: string): boolean {
  const id = osRelease.match(/^ID=("?)(\w+)\1$/m)?.[2];
  const version = Number(osRelease.match(/^VERSION_ID="?([\d.]+)"?$/m)?.[1]);
  if (id === "ubuntu") return version >= 24.04;
  if (id === "debian") return version >= 13;
  return false;
}

function readOsRelease(): string {
  try {
    return readFileSync("/etc/os-release", "utf8");
  } catch {
    return "";
  }
}

// ldd reads a binary that was downloaded, so it runs in the sandbox with the
// browsers folder readable, like the browser itself.
export async function lddInSandbox(binary: string): Promise<string> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-doctor-")));
  try {
    const workspace = join(base, "ws");
    const temp = join(base, "tmp");
    for (const folder of [workspace, temp]) mkdirSync(folder);
    const policy = browserPolicy(defaultPolicy(workspace, temp, false), []);
    const child = sandboxedSpawn(["/usr/bin/ldd", binary], policy, { cwd: workspace, env: { PATH: "/usr/bin:/bin" } });
    let stdout = "";
    child.stdout!.on("data", (chunk) => (stdout += chunk));
    await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    return stdout;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

// Not installed is fine: the browser tools are optional and off until the owner
// installs Chromium. On Linux the installed one also needs system libraries;
// desk prints the apt line and never runs sudo (docs/spec/browser.md).
export async function checkBrowser(ldd = lddInSandbox, platform = process.platform, osRelease = readOsRelease): Promise<Check> {
  const name = "browser";
  const binary = chromiumPath();
  if (!binary) return { name, ok: true, detail: "not installed, so the browser tools are off; install it in Settings, Browser" };
  const installedDetail = `Chromium ${CHROMIUM_VERSION} is installed`;
  if (platform !== "linux") return { name, ok: true, detail: installedDetail };
  let output: string;
  try {
    output = await ldd(binary);
  } catch {
    return { name, ok: true, detail: `${installedDetail}; its libraries couldn't be checked just now` };
  }
  // A failed ldd (no user namespace, no /usr/bin/ldd) prints no library lines
  // at all, and that must not read as "all its libraries".
  const listsLibraries = output.includes(" => ");
  if (!listsLibraries) return { name, ok: true, detail: `${installedDetail}; its libraries couldn't be checked just now` };
  const missing = [...output.matchAll(/^\s*(\S+) => not found/gm)].map((match) => match[1]!);
  if (missing.length === 0) return { name, ok: true, detail: `${installedDetail}, with all its libraries` };
  const packageNames = usesT64Names(osRelease()) ? { ...BROWSER_PACKAGES, ...T64_PACKAGES } : BROWSER_PACKAGES;
  const packages = new Set<string>();
  for (const library of missing) {
    const aptName = packageNames[library.split(".so")[0]!];
    if (aptName) packages.add(aptName);
  }
  const detail = `${installedDetail}, but these libraries are missing: ${missing.join(", ")}`;
  if (packages.size === 0) return { name, ok: false, detail, fix: "install the packages that provide them." };
  return { name, ok: false, detail, fix: `run \`sudo apt install ${[...packages].sort().join(" ")}\`.` };
}
