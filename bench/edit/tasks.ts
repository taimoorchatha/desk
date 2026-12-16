// The task sets. omp-edit: 40 of oh-my-pi's fixtures, each a folder with
// input/, expected/ and prompt.md, kept packed as omp packs them.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tempFolder } from "../isolation/desk.ts";
import type { Task } from "./scripts.ts";

const OMP_FIXTURES = join(import.meta.dir, "fixtures/omp/fixtures.tar.gz");

function readFolder(folder: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const path of new Bun.Glob("**/*").scanSync({ cwd: folder, dot: true })) files[path] = readFileSync(join(folder, path), "utf8");
  return files;
}

export function ompTasks(): Task[] {
  const folder = tempFolder("desk-edit-fixtures-");
  try {
    const tar = Bun.spawnSync(["tar", "-xzf", OMP_FIXTURES, "-C", folder]);
    if (tar.exitCode !== 0) throw new Error(`tar: ${tar.stderr.toString()}`);
    const ids = [...new Bun.Glob("*/prompt.md").scanSync({ cwd: folder })].map((path) => path.split("/")[0]!).sort();
    return ids.map((id) => ({
      id,
      prompt: readFileSync(join(folder, id, "prompt.md"), "utf8"),
      files: readFolder(join(folder, id, "input")),
      expected: readFolder(join(folder, id, "expected")),
    }));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
