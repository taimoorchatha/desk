import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// On macOS, which git checkpoints run comes from `xcode-select -p`, which runs
// outside the sandbox. desk's own DEVELOPER_DIR must not steer that answer,
// or whoever sets it picks the binary that reads .env files.
const root = realpathSync(mkdtempSync(join(tmpdir(), "desk-devdir-")));
const fakeGit = join(root, "fakedev/usr/bin/git");
mkdirSync(join(root, "fakedev/usr/bin"), { recursive: true });
writeFileSync(fakeGit, "#!/bin/sh\nexit 1\n");
chmodSync(fakeGit, 0o755);

// A fresh bun process, because the git path is picked once per process.
const script = `
  import { snapshot } from ${JSON.stringify(join(import.meta.dir, "../../src/checkpoints/git.ts"))};
  const argv0s = [];
  const spawn = (argv) => { argv0s.push(argv[0]); throw new Error("stop"); };
  await snapshot(process.argv[1], { spawn, storeRoot: process.argv[2] }).catch(() => {});
  console.log(argv0s[0]);
`;

test("DEVELOPER_DIR in desk's environment does not pick the git that checkpoints run", () => {
  const workspace = join(root, "ws");
  mkdirSync(workspace);
  const run = Bun.spawnSync(["bun", "-e", script, workspace, join(root, "store")], {
    env: { ...process.env, DEVELOPER_DIR: join(root, "fakedev") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const spawnedGit = run.stdout.toString().trim();
  rmSync(root, { recursive: true, force: true });
  expect(spawnedGit).toMatch(/\/git$/);
  expect(spawnedGit).not.toContain("fakedev");
});
