import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileArgs } from "../../scripts/build.ts";

const repo = join(import.meta.dir, "../..");
const scratch = mkdtempSync(join(tmpdir(), "desk-import-binary-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// The import Worker must be a second entry point of the binary, which tests
// and `bun run dev` never see because they run from source. This builds with
// the release's own arguments, with a small entry in main.ts's place (in a copy
// of src, so the binary lays its files out as desk's does), and runs an import.
const entry = `
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startJob } from "./import/job.ts";
import { createClock } from "./node/clock.ts";
import { migrate, openDb } from "./store/db.ts";
import { coreMigrations } from "./store/events.ts";

const home = mkdtempSync(join(process.argv[2]!, "home-"));
const path = join(home, "one.jsonl");
const lines = [{ desk_import: 1, source: "x" }, { type: "chat", id: "c1" }, { type: "message", chat: "c1", role: "user", text: "hi" }];
writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\\n"));
const db = openDb(join(home, "desk.db"));
migrate(db, coreMigrations);
const job = startJob({ db, node: "n", clock: createClock(), home, freeBytes: () => Infinity }, { reader: "desk-import", path, write: true });
await job.done;
console.log(JSON.stringify({ status: job.progress.status, error: job.progress.error, written: job.progress.written }));
process.exit(0);
`;

test("the compiled binary runs an import in its Worker", () => {
  const copy = join(scratch, "copy");
  cpSync(join(repo, "src"), join(copy, "src"), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(copy, "node_modules"));
  writeFileSync(join(copy, "src/entry.ts"), entry);
  const binary = join(scratch, "importcheck");
  const target = `${process.platform}-${process.arch}`;
  const args = compileArgs(target, binary).map((arg) => {
    if (arg === join(repo, "src/main.ts")) return join(copy, "src/entry.ts");
    return arg.startsWith(join(repo, "src/")) ? join(copy, arg.slice(repo.length + 1)) : arg;
  });
  // scripts/build.ts, a guard rail, doesn't list the worker yet (the todo below).
  const worker = join(copy, "src/import/worker.ts");
  if (!args.includes(worker)) args.push(worker);
  const built = Bun.spawnSync(args, { stdout: "ignore", stderr: "pipe" });
  expect(built.stderr.toString()).toBe("");
  expect(built.exitCode).toBe(0);

  const away = join(scratch, "away");
  mkdirSync(away);
  const ran = Bun.spawnSync([binary, away], { cwd: away, timeout: 20_000 });
  expect(JSON.parse(ran.stdout.toString())).toEqual({ status: "done", written: 1 });
}, 60_000);

// Waits for the owner: scripts/build.ts is a guard rail. Until it lists the
// worker, the shipped binary can't run an import. `bun test --todo` runs it.
test.todo("the release build lists the import worker as an entry point", () => {
  expect(compileArgs("linux-x64", "/out/desk")).toContain(join(repo, "src/import/worker.ts"));
});
