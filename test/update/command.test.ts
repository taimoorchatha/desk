import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { unitPath } from "../../src/service/systemd.ts";
import { runUpdate } from "../../src/update/command.ts";
import { fakeHost, LINGER_ON } from "../service/host.ts";
import { fakeRelease, sha256 } from "./fake-release.ts";

const homes: string[] = [];
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

// A Linux machine with desk 0.1.0 installed in ~/.local/bin, and a service unless told not.
// The downloaded binary answers --version as newBinary says.
function machine(env: Record<string, string>, withService = true, newBinary: Partial<Answer> = { stdout: "desk 0.2.0\n" }) {
  const fake = fakeHost("linux", { ...LINGER_ON, "-linux-x64 --version": newBinary, "--version": { stdout: "desk 0.1.0\n" } });
  homes.push(fake.home);
  const bin = join(fake.home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  fake.host.execPath = join(bin, "desk");
  writeFileSync(fake.host.execPath, "old binary");
  fake.host.env = { ...fake.host.env, ...env };
  if (withService) {
    mkdirSync(dirname(unitPath(fake.host.env)), { recursive: true });
    writeFileSync(unitPath(fake.host.env), "unit");
  }
  const deskHome = join(fake.home, ".desk");
  const update = (mode: "update" | "check" | "rollback") => runUpdate({ home: deskHome, mode, version: "0.1.0", arch: "x64" }, fake.host);
  return { ...fake, bin, deskHome, update };
}

type Answer = { code: number; stdout: string; stderr: string };
const binaries = { "desk-0.2.0-linux-x64": "new binary", "desk-0.2.0-darwin-arm64": "mac binary" };

test("desk update installs the newer release, keeps desk.previous and restarts the service", async () => {
  const release = fakeRelease("v0.2.0", binaries);
  const { host, bin, deskHome, calls, printed, update } = machine(release.env);
  try {
    expect(await update("update")).toBe(0);
    expect(readFileSync(host.execPath, "utf8")).toBe("new binary");
    expect(readFileSync(join(bin, "desk.previous"), "utf8")).toBe("old binary");
    expect(readdirSync(bin).sort()).toEqual(["desk", "desk.previous"]);
    expect(readdirSync(deskHome)).toEqual([]);
    expect(printed[0]).toStartWith("desk: updated from v0.1.0 to v0.2.0");
    expect(calls).toContain("/usr/bin/systemctl --user restart desk.service");
  } finally {
    release.stop();
  }
});

test("a hash mismatch changes nothing and leaves no download behind", async () => {
  const release = fakeRelease("v0.2.0", binaries, `${sha256("other")}  desk-0.2.0-linux-x64\n`);
  const { host, bin, deskHome, calls, printed, update } = machine(release.env);
  try {
    expect(await update("update")).toBe(1);
    expect(readFileSync(host.execPath, "utf8")).toBe("old binary");
    expect(existsSync(join(bin, "desk.previous"))).toBe(false);
    expect(readdirSync(deskHome)).toEqual([]);
    expect(printed[0]).toContain("checksum mismatch for desk-0.2.0-linux-x64");
    expect(calls.some((call) => call.includes("restart"))).toBe(false);
  } finally {
    release.stop();
  }
});

test("--check only reports, and an up-to-date desk downloads nothing", async () => {
  const release = fakeRelease("v0.2.0", binaries);
  const { host, printed, update } = machine(release.env);
  try {
    expect(await update("check")).toBe(0);
    expect(printed).toEqual(["desk: v0.2.0 is available (this is v0.1.0); run `desk update` to install it"]);
    release.tag = "v0.1.0";
    expect(await update("update")).toBe(0);
    expect(printed[1]).toBe("desk: v0.1.0 is the newest release");
    expect(release.asked.every((path) => path.endsWith("/releases/latest"))).toBe(true);
    expect(readFileSync(host.execPath, "utf8")).toBe("old binary");
  } finally {
    release.stop();
  }
});

test("--rollback swaps desk.previous back, and a second one undoes it", async () => {
  const release = fakeRelease("v0.2.0", binaries);
  const { host, bin, printed, update } = machine(release.env, false);
  try {
    expect(await update("rollback")).toBe(1);
    expect(printed[0]).toBe(`desk: there is no ${join(bin, "desk.previous")} to roll back to`);
    await update("update");
    expect(await update("rollback")).toBe(0);
    expect(readFileSync(host.execPath, "utf8")).toBe("old binary");
    expect(readFileSync(join(bin, "desk.previous"), "utf8")).toBe("new binary");
    expect(printed.at(-2)).toStartWith("desk: rolled back to desk 0.1.0");
    expect(printed.at(-1)).toBe("desk: restart desk to run this version");
    await update("rollback");
    expect(readFileSync(host.execPath, "utf8")).toBe("new binary");
    expect(readdirSync(bin).sort()).toEqual(["desk", "desk.previous"]);
  } finally {
    release.stop();
  }
});

test("a binary that won't start here, or says it is another version, is refused with nothing changed", async () => {
  const release = fakeRelease("v0.2.0", binaries);
  try {
    for (const answer of [{ code: 126, stderr: "bad CPU type in executable" }, { stdout: "desk 0.1.0\n" }]) {
      const { host, bin, calls, printed, update } = machine(release.env, true, answer);
      expect(await update("update")).toBe(1);
      expect(readFileSync(host.execPath, "utf8")).toBe("old binary");
      expect(existsSync(join(bin, "desk.previous"))).toBe(false);
      expect(printed[0]).toContain("didn't start as desk 0.2.0 on this computer");
      expect(calls.some((call) => call.includes("restart"))).toBe(false);
    }
  } finally {
    release.stop();
  }
});

// The recovery when the new desk won't start: ~/.local/bin/desk.previous update --rollback.
test("--rollback run as desk.previous swaps it with the desk beside it", async () => {
  const release = fakeRelease("v0.2.0", binaries);
  const { host, bin, printed, update } = machine(release.env, false);
  try {
    await update("update");
    host.execPath = join(bin, "desk.previous");
    expect(await update("rollback")).toBe(0);
    expect(readFileSync(join(bin, "desk"), "utf8")).toBe("old binary");
    expect(readFileSync(join(bin, "desk.previous"), "utf8")).toBe("new binary");
    expect(printed.at(-2)).toStartWith("desk: rolled back to desk 0.1.0");
  } finally {
    release.stop();
  }
});

test("from a source checkout it refuses and says to git pull", async () => {
  const { host, printed, update } = machine({});
  host.compiled = false;
  expect(await update("update")).toBe(1);
  expect(await update("rollback")).toBe(1);
  expect(printed).toEqual(Array(2).fill("desk: this desk runs from a source checkout; update it with `git pull`"));
});

test("a Homebrew install is left alone in every mode and told to use brew upgrade", async () => {
  const release = fakeRelease("v0.2.0", binaries);
  const { host, bin, printed, update } = machine(release.env);
  try {
    const cellar = join(host.env.HOME!, "Cellar", "desk", "0.1.0", "bin");
    mkdirSync(cellar, { recursive: true });
    writeFileSync(join(cellar, "desk"), "old binary");
    symlinkSync(join(cellar, "desk"), join(bin, "desk-brew"));
    host.execPath = join(bin, "desk-brew");
    for (const mode of ["update", "check", "rollback"] as const) expect(await update(mode)).toBe(1);
    expect(printed).toEqual(Array(3).fill("desk: installed with Homebrew, run `brew upgrade desk`"));
    expect(readFileSync(join(cellar, "desk"), "utf8")).toBe("old binary");
    expect(readdirSync(bin).sort()).toEqual(["desk", "desk-brew"]);
    expect(release.asked).toEqual([]);
  } finally {
    release.stop();
  }
});
