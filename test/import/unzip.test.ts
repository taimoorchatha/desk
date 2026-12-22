import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { unzipExport } from "../../src/import/unzip.ts";
import { checkBwrapAtStart } from "../../src/sandbox/bwrap-version.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";
import { makeZip } from "./make-zip.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-unzip-test-")));
const home = join(base, "home");
const savedHome = process.env.HOME;
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);

beforeAll(() => {
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

function zipFile(name: string, zip: Buffer): string {
  const path = join(home, name);
  writeFileSync(path, zip);
  return path;
}

describe.skipIf(noSandbox)("unzipping an export", () => {
  test("the zip's files come out in a fresh temp folder, without the copy it read", async () => {
    const zip = zipFile("export.zip", makeZip([{ name: "conversations.json", data: "[]" }, { name: "media/a.png", data: "png" }]));
    const unzipped = await unzipExport(zip);
    try {
      expect(dirname(unzipped.folder)).toBe(unzipped.temp);
      expect(readFileSync(join(unzipped.folder, "conversations.json"), "utf8")).toBe("[]");
      expect(readFileSync(join(unzipped.folder, "media", "a.png"), "utf8")).toBe("png");
      expect(readdirSync(unzipped.temp)).toEqual(["export"]);
      expect(unzipped.problems).toEqual([]);
    } finally {
      rmSync(unzipped.temp, { recursive: true, force: true });
    }
  });

  test("entries named outside the zip are left out, and nothing is written outside", async () => {
    const zip = zipFile(
      "slip.zip",
      makeZip([
        { name: "ok.txt", data: "ok" },
        { name: "../escape.txt", data: "escaped" },
        { name: "../a[1]*?.txt", data: "escaped" },
        { name: "/abs.txt", data: "escaped" },
      ]),
    );
    const unzipped = await unzipExport(zip);
    try {
      expect(unzipped.problems.map((problem) => problem.file)).toEqual(["../escape.txt", "../a[1]*?.txt", "/abs.txt"]);
      // Not even with ../ stripped, as unzip would otherwise do.
      expect(readdirSync(unzipped.folder)).toEqual(["ok.txt"]);
      expect(existsSync(join(unzipped.temp, "escape.txt"))).toBe(false);
      expect(existsSync(join(dirname(unzipped.temp), "escape.txt"))).toBe(false);
    } finally {
      rmSync(unzipped.temp, { recursive: true, force: true });
    }
  });

  test("a link in the zip is removed, so no path leads out of the folder", async () => {
    const secret = join(home, "secret.txt");
    writeFileSync(secret, "SECRET");
    const zip = zipFile("link.zip", makeZip([{ name: "photo.png", data: secret, link: true }, { name: "ok.txt", data: "ok" }]));
    const unzipped = await unzipExport(zip);
    try {
      expect(readdirSync(unzipped.folder)).toEqual(["ok.txt"]);
      expect(unzipped.problems).toEqual([{ problem: "this entry is a link, not a file, so it is left out", file: "photo.png" }]);
      expect(lstatSync(secret).isFile()).toBe(true);
    } finally {
      rmSync(unzipped.temp, { recursive: true, force: true });
    }
  });

  test("a zip that unzips to more than the disk has spare is refused, and its temp folder removed", async () => {
    const zip = zipFile("big.zip", makeZip([{ name: "a.txt", data: "x".repeat(5000), deflate: true }]));
    let temp = "";
    const freeBytes = (folder: string) => {
      temp = folder;
      return 1024 ** 3 + 4000;
    };
    await expect(unzipExport(zip, { freeBytes })).rejects.toThrow("big.zip unzips to 5000 bytes, more than the disk has free less 1 GB");
    expect(temp).toContain("desk-import-");
    expect(existsSync(temp)).toBe(false);
  });

  // Info-ZIP writes all an entry inflates to, whatever its headers declare.
  test("a zip that unzips to more than its headers declare is stopped by what reaches the disk", async () => {
    const zip = zipFile("bomb.zip", makeZip([{ name: "conversations.json", data: Buffer.alloc(4 * 1024 * 1024), deflate: true, declaredSize: 1000 }]));
    let temp = "";
    // A disk with 20,000 bytes to spare, less what the temp folder holds.
    const freeBytes = (folder: string) => {
      temp = folder;
      const files = readdirSync(folder, { recursive: true }).map((name) => statSync(join(folder, String(name))));
      const used = files.reduce((sum, file) => sum + (file.isFile() ? file.size : 0), 0);
      return 1024 ** 3 + 20_000 - used;
    };
    await expect(unzipExport(zip, { freeBytes })).rejects.toThrow("bomb.zip unzips to more than the disk has free less 1 GB");
    expect(existsSync(temp)).toBe(false);
  });

  test("a zip bigger than the disk has spare isn't even copied", async () => {
    const zip = zipFile("huge.zip", makeZip([{ name: "a.txt", data: "x".repeat(5000) }]));
    let temp = "";
    const freeBytes = (folder: string) => {
      temp = folder;
      return 1024 ** 3 + 1000;
    };
    await expect(unzipExport(zip, { freeBytes })).rejects.toThrow("huge.zip is bigger than the disk has free less 1 GB");
    expect(existsSync(join(temp, "export.zip"))).toBe(false);
    expect(existsSync(temp)).toBe(false);
  });

  test("a file that isn't a zip fails with a plain message", async () => {
    const zip = zipFile("not.zip", Buffer.from("not a zip"));
    await expect(unzipExport(zip)).rejects.toThrow("desk couldn't unzip not.zip: unzip can't read it");
  });
});

// bubblewrap 0.3.0 refuses desk's --ro-bind-try with exit 1, which unzip uses
// for warnings, so every export was imported as empty (#99). No sandbox is
// needed: the refusal comes before anything runs.
test("an export names the sandbox when the bubblewrap found at start is too old (#99)", async () => {
  const bin = mkdtempSync(join(tmpdir(), "desk-fake-bwrap-"));
  const fake = join(bin, "bwrap");
  writeFileSync(fake, '#!/bin/sh\necho "bubblewrap 0.3.0"\n');
  chmodSync(fake, 0o755);
  const zip = zipFile("old-bwrap.zip", makeZip([{ name: "conversations.json", data: "[]" }]));
  try {
    expect(checkBwrapAtStart(fake, true)?.detail).toContain("version 0.3.0");
    await expect(unzipExport(zip)).rejects.toThrow(`The sandbox can't start, so desk didn't unzip the export: the bubblewrap at ${fake} is version 0.3.0`);
  } finally {
    checkBwrapAtStart(fake, false);
    rmSync(bin, { recursive: true, force: true });
  }
});
