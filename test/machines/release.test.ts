import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRelease, releaseTarget } from "../../src/machines/release.ts";

const base = mkdtempSync(join(tmpdir(), "desk-release-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const laptopOs = process.platform === "darwin" ? "Darwin" : "Linux";
const laptopArch = process.arch === "x64" ? "x86_64" : "arm64";
const otherOs = laptopOs === "Darwin" ? "Linux" : "Darwin";

let count = 0;
function folders() {
  count += 1;
  const home = join(base, `home${count}`);
  const checkout = join(base, `checkout${count}`);
  mkdirSync(home, { recursive: true });
  mkdirSync(checkout, { recursive: true });
  return { home, checkout };
}

function putRelease(dir: string, name: string, body: string, sums: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), body);
  writeFileSync(join(dir, "SHASUMS256.txt"), sums);
}

const query = (over: { home: string; checkout: string | null; [key: string]: unknown }) => ({ version: "0.1.0", os: "Linux", arch: "x86_64", execPath: "/nowhere", compiled: false, ...over });

test("targets use the names scripts/build.ts gives them", () => {
  expect(releaseTarget("Linux", "x86_64")).toBe("linux-x64");
  expect(releaseTarget("Linux", "aarch64")).toBe("linux-arm64");
  expect(releaseTarget("Darwin", "arm64")).toBe("darwin-arm64");
});

test("a compiled laptop for the same OS and CPU sends its own binary", async () => {
  const { home } = folders();
  const self = join(home, "desk");
  writeFileSync(self, "self binary");
  const found = await findRelease(query({ os: laptopOs, arch: laptopArch, home, checkout: null, execPath: self, compiled: true }));
  expect(found).toEqual({ file: self, sha256: sha("self binary"), source: "self" });
});

test("a compiled laptop for another OS looks in the releases folder", async () => {
  const { home } = folders();
  const name = `desk-0.1.0-${releaseTarget(otherOs, laptopArch)}`;
  const dir = join(home, "releases", "0.1.0");
  putRelease(dir, name, "other", `${sha("x")}  desk-0.1.0-other\n${sha("other")}  ${name}\n`);
  const found = await findRelease(query({ os: otherOs, arch: laptopArch, home, checkout: null, execPath: join(home, "nope"), compiled: true }));
  expect(found).toEqual({ file: join(dir, name), sha256: sha("other"), source: "releases" });
});

test("a SHASUMS line that doesn't match is a hard refusal", async () => {
  const { home, checkout } = folders();
  const dir = join(home, "releases", "0.1.0");
  putRelease(dir, "desk-0.1.0-linux-x64", "tampered", `${sha("original")}  desk-0.1.0-linux-x64\n`);
  putRelease(join(checkout, "dist"), "desk-0.1.0-linux-x64", "good", `${sha("good")}  desk-0.1.0-linux-x64\n`);
  await expect(findRelease(query({ home, checkout }))).rejects.toThrow("refusing to use it");
});

test("a checkout's dist/ is used when it carries a matching line", async () => {
  const { home, checkout } = folders();
  const dir = join(checkout, "dist");
  putRelease(dir, "desk-0.1.0-linux-x64", "built", `${sha("built")} *desk-0.1.0-linux-x64\n`);
  const found = await findRelease(query({ home, checkout }));
  expect(found).toEqual({ file: join(dir, "desk-0.1.0-linux-x64"), sha256: sha("built"), source: "checkout" });
});

test("a binary with no SHASUMS line for its exact name isn't used", async () => {
  const { home, checkout } = folders();
  putRelease(join(checkout, "dist"), "desk-0.1.0-linux-x64", "built", `${sha("built")}  desk-0.1.0-linux-x64.old\n`);
  const found = await findRelease(query({ home, checkout }));
  expect(found).toEqual({
    kind: "you-run",
    commands: [["bun", "run", "build", "linux-x64"]],
    why: `desk has no desk-0.1.0-linux-x64 at version 0.1.0. Build it: run this in ${checkout}, then press "I ran it".`,
  });
});

test("with no checkout, it says where to put the release and guesses no URL", async () => {
  const { home } = folders();
  const found = await findRelease(query({ home, checkout: null }));
  expect(found).toEqual({
    kind: "you-run",
    commands: [],
    why: `desk has no desk-0.1.0-linux-x64. Put desk-0.1.0-linux-x64 and SHASUMS256.txt from the v0.1.0 release into ${join(home, "releases", "0.1.0")}/, then press "I ran it".`,
  });
});
