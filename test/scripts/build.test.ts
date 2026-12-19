import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allTargets, binaryName, build, compileArgs } from "../../scripts/build.ts";

const outDir = mkdtempSync(join(tmpdir(), "desk-build-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

test("binary names carry the version and the target", () => {
  expect(binaryName("0.1.0", "darwin-arm64")).toBe("desk-0.1.0-darwin-arm64");
  expect(allTargets).toEqual(["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]);
});

test("binaries are compiled to bytecode as ESM, for a faster start", () => {
  const args = compileArgs("linux-x64", "/out/desk");
  expect(args).toContain("--bytecode");
  expect(args).toContain("--format=esm");
});

test("the web UI is built minified, with React's production build", () => {
  expect(compileArgs("linux-x64", "/out/desk")).toContain("--production");
});

test("the release publishes install.sh beside the binaries", () => {
  const workflow = readFileSync(join(import.meta.dir, "../../.github/workflows/release.yml"), "utf8");
  const publish = workflow.split("\n").find((line) => line.includes("gh release create"));
  expect(publish).toContain("dist/* install.sh");
});

// Only this machine's own target, so the test needs no download and stays fast.
test("builds a binary and a SHASUMS256.txt that matches it", () => {
  const target = `${process.platform}-${process.arch}`;
  expect(allTargets).toContain(target);
  const { version } = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8"));
  const name = `desk-${version}-${target}`;

  expect(build([target], outDir)).toEqual([name, "SHASUMS256.txt"]);

  const binary = join(outDir, name);
  expect(statSync(binary).mode & 0o111).not.toBe(0);
  const hash = createHash("sha256").update(readFileSync(binary)).digest("hex");
  expect(readFileSync(join(outDir, "SHASUMS256.txt"), "utf8")).toBe(`${hash}  ${name}\n`);
}, 60_000);
