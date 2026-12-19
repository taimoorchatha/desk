import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadChecked, expectedHash, newestRelease, releaseServer, versionOf } from "../../src/update/release.ts";
import { fakeRelease, sha256 } from "./fake-release.ts";

const folders: string[] = [];
function tempFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), "desk-release-"));
  folders.push(folder);
  return folder;
}
afterAll(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

const noGh = () => ({ code: 127, stdout: "", stderr: "gh is not installed" });

test("the fake release server is honoured only in dev mode and on a loopback origin", () => {
  const github = { api: "https://api.github.com", downloads: "https://github.com" };
  expect(releaseServer({ DESK_DEV: "1", DESK_UPDATE_FAKE: "http://127.0.0.1:9" })).toEqual({ api: "http://127.0.0.1:9", downloads: "http://127.0.0.1:9" });
  expect(releaseServer({ DESK_UPDATE_FAKE: "http://127.0.0.1:9" })).toEqual(github);
  expect(releaseServer({ DESK_DEV: "1", DESK_UPDATE_FAKE: "http://evil.example:9" })).toEqual(github);
  expect(releaseServer({ DESK_DEV: "1", DESK_UPDATE_FAKE: "https://127.0.0.1:9" })).toEqual(github);
  expect(releaseServer({ DESK_DEV: "1", DESK_UPDATE_FAKE: "http://127.0.0.1:9/path" })).toEqual(github);
});

test("only a plain vX.Y.Z tag is a version, and only an exact SHASUMS line a hash", () => {
  expect(versionOf("v0.2.0")).toBe("0.2.0");
  expect(versionOf("v0.2.0-rc.1\n")).toBe("0.2.0-rc.1");
  expect(versionOf("0.2.0")).toBeNull();
  expect(versionOf("v0.2.0/../x")).toBeNull();
  const hash = "a".repeat(64);
  expect(expectedHash(`${hash}  desk-1-darwin-arm64\n`, "desk-1-darwin-arm64")).toBe(hash);
  expect(expectedHash(`${hash}  desk-1-darwin-arm64.bak\n`, "desk-1-darwin-arm64")).toBeNull();
  expect(expectedHash(`xyz  desk-1-darwin-arm64\n`, "desk-1-darwin-arm64")).toBeNull();
});

test("the newest public release is found and its binary downloaded once the hash matches", async () => {
  const fake = fakeRelease("v0.2.0", { "desk-0.2.0-linux-x64": "new binary" });
  try {
    const release = await newestRelease(fake.env, noGh);
    expect(release).toEqual({ version: "0.2.0", via: "https" });
    const binary = await downloadChecked(release, "linux-x64", tempFolder(), fake.env, noGh);
    expect(readFileSync(binary, "utf8")).toBe("new binary");
  } finally {
    fake.stop();
  }
});

test("a hash mismatch is refused", async () => {
  const sums = `${sha256("something else")}  desk-0.2.0-linux-x64\n`;
  const fake = fakeRelease("v0.2.0", { "desk-0.2.0-linux-x64": "tampered binary" }, sums);
  try {
    const release = await newestRelease(fake.env, noGh);
    await expect(downloadChecked(release, "linux-x64", tempFolder(), fake.env, noGh)).rejects.toThrow("checksum mismatch for desk-0.2.0-linux-x64");
  } finally {
    fake.stop();
  }
});

test("a release with no binary for this platform downloads nothing more", async () => {
  const fake = fakeRelease("v0.2.0", { "desk-0.2.0-linux-x64": "new binary" });
  try {
    const release = await newestRelease(fake.env, noGh);
    await expect(downloadChecked(release, "darwin-arm64", tempFolder(), fake.env, noGh)).rejects.toThrow("v0.2.0 has no desk binary for darwin-arm64");
    expect(fake.asked.some((path) => path.endsWith("linux-x64"))).toBe(false);
  } finally {
    fake.stop();
  }
});

test("a private repo (404) is asked through gh, which downloads into the folder", async () => {
  const fake = fakeRelease(null, {});
  const calls: string[] = [];
  const folder = tempFolder();
  const gh = (args: string[]) => {
    calls.push(args.join(" "));
    if (args[1] === "view") return { code: 0, stdout: "v0.3.0\n", stderr: "" };
    writeFileSync(join(folder, "SHASUMS256.txt"), `${sha256("gh binary")}  desk-0.3.0-linux-x64\n`);
    writeFileSync(join(folder, "desk-0.3.0-linux-x64"), "gh binary");
    return { code: 0, stdout: "", stderr: "" };
  };
  try {
    const release = await newestRelease(fake.env, gh);
    expect(release).toEqual({ version: "0.3.0", via: "gh" });
    const binary = await downloadChecked(release, "linux-x64", folder, fake.env, gh);
    expect(readFileSync(binary, "utf8")).toBe("gh binary");
    expect(calls[1]).toBe(`release download v0.3.0 --repo taimoorchatha/desk --dir ${folder} --pattern SHASUMS256.txt --pattern desk-0.3.0-linux-x64`);
    await expect(newestRelease(fake.env, noGh)).rejects.toThrow("gh isn't installed");
  } finally {
    fake.stop();
  }
});
