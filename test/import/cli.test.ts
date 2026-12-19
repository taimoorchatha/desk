// `desk import` from the command line (docs/spec/import.md, IMK): the list,
// a dry run that writes nothing, an import, undo and restore, the refusal
// while desk runs, and settings.json's file limits. Synthetic files only,
// under a fake HOME.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../../src/cli/args.ts";
import { linkSocketPath } from "../../src/http/link.ts";
import { runImportCommand } from "../../src/import/cli.ts";
import { openDb } from "../../src/store/db.ts";
import { eventsOfTypes } from "../../src/store/events.ts";
import { freePort, leash, runDesk, tempHome } from "../cli/run.ts";

// Short, because the link socket's path must fit in about 100 bytes.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "dk-imk-")));
const fakeHome = join(scratch, "h");
const KEY = "sk-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5";
// Where a reader would look instead of HOME; the owner's real ones must not count.
const READER_VARIABLES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "KIRO_HOME", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"];
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  mkdirSync(fakeHome);
  for (const name of ["HOME", ...READER_VARIABLES]) saved[name] = process.env[name];
  for (const name of READER_VARIABLES) delete process.env[name];
  process.env.HOME = fakeHome;
});
afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

let homes = 0;
function deskHome(): string {
  homes++;
  return join(scratch, `d${homes}`);
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (text: string) => out.push(text), err: (text: string) => err.push(text) } };
}

// A desk-import file of `count` chats, each a question and an answer.
function importFile(name: string, count: number, extra: object[] = []): string {
  const lines: object[] = [{ desk_import: 1, source: "work-harness" }];
  for (let n = 0; n < count; n++) {
    lines.push({ type: "chat", id: `c${n}`, title: `Chat ${n}` });
    lines.push({ type: "message", chat: `c${n}`, id: `m${n}`, role: "user", text: `question ${n}` });
    lines.push({ type: "message", chat: `c${n}`, role: "assistant", text: `answer ${n}` });
  }
  const path = join(scratch, name);
  writeFileSync(path, [...lines, ...extra].map((line) => JSON.stringify(line)).join("\n"));
  return path;
}

function eventsIn(home: string, types: string[]) {
  const db = openDb(join(home, "desk.db"));
  try {
    return eventsOfTypes(db, types);
  } finally {
    db.close();
  }
}

test("import takes a source and a path, undo and restore take a batch", () => {
  expect(parseArgs(["import"])).toEqual({ action: "import", importing: { verb: "list" } });
  expect(parseArgs(["import", "--json"])).toEqual({ action: "import", importing: { verb: "list" }, json: true });
  const run = { verb: "run", source: "desk-import", path: "chats.jsonl", dryRun: true, flagSecrets: true } as const;
  expect(parseArgs(["import", "desk-import", "chats.jsonl", "--dry-run", "--flag-secrets"])).toEqual({ action: "import", importing: run });
  // A path that is also a command's name is still a path.
  expect(parseArgs(["import", "codex", "link"])).toEqual({ action: "import", importing: { verb: "run", source: "codex", path: "link" } });
  expect(parseArgs(["import", "undo", "b1"])).toEqual({ action: "import", importing: { verb: "undo", batch: "b1" } });
  expect(parseArgs(["import", "restore", "b1"])).toEqual({ action: "import", importing: { verb: "restore", batch: "b1" } });
});

test("import refuses words and flags out of place", () => {
  expect(parseArgs(["import", "undo"])).toBe("import undo needs a batch id");
  expect(parseArgs(["import", "codex", "a", "b"])).toBe('unknown command or option "b"');
  expect(parseArgs(["import", "undo", "b1", "--dry-run"])).toBe("--dry-run goes only after import SOURCE");
  expect(parseArgs(["import", "--flag-secrets"])).toBe("--flag-secrets goes only after import SOURCE");
  expect(parseArgs(["doctor", "--dry-run"])).toBe("--dry-run goes only after import SOURCE");
  expect(parseArgs(["doctor", "import"])).toBe("give one command at a time, not both doctor and import");
});

test("desk import lists every reader, with what it finds under HOME", async () => {
  cpSync(join(import.meta.dir, "fixtures", "claude-code", "projects"), join(fakeHome, ".claude", "projects"), { recursive: true });
  try {
    const shown = capture();
    expect(await runImportCommand({ verb: "list" }, deskHome(), false, shown.io)).toBe(0);
    expect(shown.out[0]).toBe("claude-code  Claude Code · 2 chats · ~/.claude/projects");
    expect(shown.out).toContain("desk-import  desk-import file · give its path: desk import desk-import PATH");
    expect(shown.out).toHaveLength(7);

    const machine = capture();
    await runImportCommand({ verb: "list" }, deskHome(), true, machine.io);
    const rows = JSON.parse(machine.out[0]!);
    expect(rows[0]).toEqual({ id: "claude-code", name: "Claude Code", path: join(fakeHome, ".claude", "projects"), chats: 2 });
    expect(rows.map((row: { id: string }) => row.id)).toEqual(["claude-code", "codex", "pi", "oh-my-pi", "kiro", "chatgpt", "desk-import"]);
  } finally {
    rmSync(join(fakeHome, ".claude"), { recursive: true, force: true });
  }
});

test("a dry run shows what would come in, with secrets masked, and writes nothing", async () => {
  const home = deskHome();
  const path = importFile("dry.jsonl", 2, [{ type: "message", chat: "c1", role: "user", text: `my key is ${KEY}` }]);
  const shown = capture();
  expect(await runImportCommand({ verb: "run", source: "desk-import", path, dryRun: true }, home, false, shown.io)).toBe(0);
  expect(shown.out[0]).toMatch(/^2 new · 5 messages · 1 secret will be replaced · about \d+ MB$/);
  expect(shown.out).toContain("Secrets: openai key 1");
  expect(shown.out).toContain("  Chat 1: 1");
  expect(shown.out.at(-1)).toBe(`Nothing was written. To import: desk import desk-import ${path}`);
  expect(shown.out.join("\n")).not.toContain(KEY);
  expect(existsSync(home)).toBe(false);
});

test("an import writes the chats, says so again as already here, and undo and restore hide and show its batch", async () => {
  const home = deskHome();
  const path = importFile("three.jsonl", 3);
  const first = capture();
  expect(await runImportCommand({ verb: "run", source: "desk-import", path }, home, true, first.io)).toBe(0);
  const { batch, chats } = JSON.parse(first.out[0]!);
  expect(chats.new).toBe(3);
  expect(eventsIn(home, ["import.complete"])).toHaveLength(3);

  const again = capture();
  await runImportCommand({ verb: "run", source: "desk-import", path }, home, false, again.io);
  expect(again.out[0]).toMatch(/^0 new · 3 already here · 0 messages · about 0 MB$/);
  expect(again.out.at(-1)).toBe("Nothing new to import.");

  const undo = capture();
  expect(await runImportCommand({ verb: "undo", batch }, home, false, undo.io)).toBe(0);
  expect(undo.out).toEqual([`Hid 3 chats of batch ${batch}. To show them again: desk import restore ${batch}`]);
  expect(eventsIn(home, ["import.hidden"]).map((event) => event.data)).toEqual([1, 2, 3].map(() => ({ batch, hidden: true })));
  const twice = capture();
  await runImportCommand({ verb: "undo", batch }, home, false, twice.io);
  expect(twice.out).toEqual([`The chats of batch ${batch} are already hidden.`]);

  const restore = capture();
  expect(await runImportCommand({ verb: "restore", batch }, home, false, restore.io)).toBe(0);
  expect(restore.out).toEqual([`Showed 3 chats of batch ${batch} again.`]);
  expect(eventsIn(home, ["import.hidden"]).slice(3).map((event) => event.data)).toEqual([1, 2, 3].map(() => ({ batch, hidden: false })));

  const unknown = capture();
  expect(await runImportCommand({ verb: "undo", batch: "no-such-batch" }, home, false, unknown.io)).toBe(1);
  expect(unknown.err).toEqual([`desk: no import batch no-such-batch in ${home}`]);
});

test("the text after an import names its batch, so it can be undone", async () => {
  const home = deskHome();
  const shown = capture();
  await runImportCommand({ verb: "run", source: "desk-import", path: importFile("one.jsonl", 1) }, home, false, shown.io);
  const created = eventsIn(home, ["thread.created"]);
  const batch = (created[0]!.data as { imported: { batch: string } }).imported.batch;
  expect(shown.out.at(-1)).toBe(`Imported 1 chat. To undo: desk import undo ${batch}`);
});

test("the text report prints no control character from the source", async () => {
  const esc = String.fromCharCode(27);
  const lines = [
    { desk_import: 1, source: "work-harness" },
    { type: "chat", id: "c0", title: `${esc}]0;owned${String.fromCharCode(7)} ${KEY}` },
    { type: "message", chat: "c0", role: "user", text: "hi" },
    { type: "chat", id: `${esc}[3A${esc}[2K0 new`, title: "a" },
    { type: "chat", id: `${esc}[3A${esc}[2K0 new`, title: "b" },
  ];
  const path = join(scratch, "escapes.jsonl");
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n"));
  const shown = capture();
  expect(await runImportCommand({ verb: "run", source: "desk-import", path, dryRun: true }, deskHome(), false, shown.io)).toBe(0);
  const printed = shown.out.join("\n");
  expect(printed).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  expect(printed).toContain("\\u001b[3A");
});

test("Ctrl-C cancels the job, which stops and tidies up, and the import ends with 130", async () => {
  const home = deskHome();
  const before = process.listeners("SIGINT");
  const isNew = (listener: (typeof before)[number]) => !before.includes(listener);
  const shown = capture();
  const running = runImportCommand({ verb: "run", source: "desk-import", path: importFile("interrupted.jsonl", 50) }, home, false, shown.io);
  while (!process.listeners("SIGINT").some(isNew)) await Bun.sleep(1);
  // While the job runs, only its own listener hears Ctrl-C: the sandbox's would exit at once.
  expect(process.listeners("SIGINT").filter((listener) => !isNew(listener))).toEqual([]);
  // Called directly, as emitting the signal would also reach bun test's own listener.
  process.listeners("SIGINT").find(isNew)!("SIGINT");
  expect(await running).toBe(130);
  expect(shown.err.at(-1)).toBe("desk: cancelled; nothing was written");
  expect(eventsIn(home, ["thread.created"])).toEqual([]);
  expect(process.listeners("SIGINT")).toEqual(before);
});

// A home made by hand before desk's first start, to hold settings.json.
test("an import makes an existing open home private, as a starting desk does", async () => {
  const home = deskHome();
  mkdirSync(home, { mode: 0o755 });
  chmodSync(home, 0o755);
  const shown = capture();
  expect(await runImportCommand({ verb: "run", source: "desk-import", path: importFile("private.jsonl", 1) }, home, false, shown.io)).toBe(0);
  expect(statSync(home).mode & 0o777).toBe(0o700);
  expect(shown.err).toContain(`desk: made ${home} private to you`);
});

// Undo finds records by the batch on their thread.created, so a batch that
// only added to records already here has nothing of its own to undo.
test("an import that only adds to records already here offers no undo", async () => {
  const home = deskHome();
  const path = importFile("grows.jsonl", 1);
  await runImportCommand({ verb: "run", source: "desk-import", path }, home, false, capture().io);
  writeFileSync(path, `${readFileSync(path, "utf8")}\n${JSON.stringify({ type: "message", chat: "c0", role: "user", text: "and one more" })}`);
  const grown = capture();
  expect(await runImportCommand({ verb: "run", source: "desk-import", path }, home, false, grown.io)).toBe(0);
  expect(grown.out.at(-1)).toBe("Added to 1 chat already here. Undoing the import that made a chat hides what this added to it too.");
});

test("while desk runs, an import and an undo are refused and write nothing; a dry run still works", async () => {
  const home = deskHome();
  mkdirSync(home, { recursive: true });
  const running = Bun.serve({ unix: linkSocketPath(home), fetch: () => new Response("desk") });
  try {
    const path = importFile("busy.jsonl", 1);
    const refused = capture();
    expect(await runImportCommand({ verb: "run", source: "desk-import", path }, home, false, refused.io)).toBe(1);
    expect(refused.err).toEqual(["desk: desk is running: import from Settings, Import, or stop desk first"]);
    expect(existsSync(join(home, "desk.db"))).toBe(false);

    const dry = capture();
    expect(await runImportCommand({ verb: "run", source: "desk-import", path, dryRun: true }, home, false, dry.io)).toBe(0);
    expect(dry.out[0]).toStartWith("1 new · 2 messages");

    writeFileSync(join(home, "desk.db"), "");
    const undo = capture();
    expect(await runImportCommand({ verb: "undo", batch: "b1" }, home, false, undo.io)).toBe(1);
    expect(undo.err).toEqual(["desk: desk is running: import from Settings, Import, or stop desk first"]);
  } finally {
    running.stop(true);
  }
});

// Each would plan from the log as it was before the other wrote, so both
// would write every chat; a desk started meanwhile would never tell its tabs.
test("while an import writes, a second import and a starting desk are refused, and the socket is free after", async () => {
  const home = deskHome();
  const before = process.listeners("SIGINT");
  const first = capture();
  const running = runImportCommand({ verb: "run", source: "desk-import", path: importFile("long.jsonl", 10_000) }, home, false, first.io);
  while (!existsSync(linkSocketPath(home))) await Bun.sleep(5);

  const second = capture();
  expect(await runImportCommand({ verb: "run", source: "desk-import", path: importFile("short.jsonl", 2) }, home, false, second.io)).toBe(1);
  expect(second.err).toEqual(["desk: another desk import is writing to this desk; wait for it to finish"]);

  const { base, env } = tempHome();
  try {
    const deskEnv = { ...env, DESK_HOME: home, DESK_PORT: String(freePort()), DESK_DEV_NO_OPEN: "1" };
    const desk = Bun.spawn([process.execPath, "--no-env-file", "--preload", leash, join(import.meta.dir, "../../src/main.ts")], { env: deskEnv, stdout: "ignore", stderr: "pipe" });
    expect(await desk.exited).toBe(1);
    expect(await new Response(desk.stderr).text()).toContain("desk is already running");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }

  // Still writing, and cancelled, so the test needn't wait for all of it.
  process.listeners("SIGINT").find((listener) => !before.includes(listener))!("SIGINT");
  expect(await running).toBe(130);
  const keys = eventsIn(home, ["thread.created"]).map((event) => (event.data as { imported: { id: string } }).imported.id);
  expect(new Set(keys).size).toBe(keys.length);
  const answer = await fetch("http://desk/", { unix: linkSocketPath(home) }).catch(() => null);
  expect(answer).toBeNull();
}, 60_000);

test("of two imports started together, one writes and the other is refused", async () => {
  const home = deskHome();
  const path = importFile("together.jsonl", 20);
  const [one, two] = [capture(), capture()];
  const codes = await Promise.all([one, two].map((each) => runImportCommand({ verb: "run", source: "desk-import", path }, home, false, each.io)));
  expect(codes.toSorted()).toEqual([0, 1]);
  expect([...one.err, ...two.err]).toContain("desk: another desk import is writing to this desk; wait for it to finish");
  expect(eventsIn(home, ["thread.created"])).toHaveLength(20);
});

test("a link socket file a crash left behind doesn't stop an import", async () => {
  const home = deskHome();
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(linkSocketPath(home), "");
  expect(await runImportCommand({ verb: "run", source: "desk-import", path: importFile("stale.jsonl", 1) }, home, false, capture().io)).toBe(0);
  expect(eventsIn(home, ["thread.created"])).toHaveLength(1);
});

test("settings.json's import.fileLimits is passed to the job, and a bad one is named", async () => {
  const home = deskHome();
  mkdirSync(home, { recursive: true });
  const picture = { type: "attachment", chat: "c0", message: "m0", name: "dot.png", mime: "image/png", base64: Buffer.from("not really a png").toString("base64") };
  const path = importFile("picture.jsonl", 1, [picture]);
  const run = { verb: "run", source: "desk-import", path, dryRun: true } as const;

  const unlimited = capture();
  await runImportCommand(run, home, false, unlimited.io);
  expect(unlimited.out[0]).not.toContain("too large");

  writeFileSync(join(home, "settings.json"), JSON.stringify({ import: { fileLimits: { file: 4 } } }));
  const limited = capture();
  await runImportCommand(run, home, false, limited.io);
  expect(limited.out[0]).toContain("1 file too large");

  writeFileSync(join(home, "settings.json"), JSON.stringify({ import: { fileLimits: { file: "big" } } }));
  const broken = capture();
  await runImportCommand(run, home, false, broken.io);
  expect(broken.err[0]).toContain("import.fileLimits needs file and batch as whole numbers of bytes");
  expect(broken.out[0]).not.toContain("too large");
});

test("an unknown source, and a source with no path and nothing found, are refused", async () => {
  const unknown = capture();
  expect(await runImportCommand({ verb: "run", source: "word-processor" }, deskHome(), false, unknown.io)).toBe(2);
  expect(unknown.err).toEqual(["desk: desk has no reader named word-processor; run `desk import` to see them"]);

  const pathless = capture();
  expect(await runImportCommand({ verb: "run", source: "desk-import" }, deskHome(), false, pathless.io)).toBe(1);
  expect(pathless.err).toEqual(["desk: desk found no desk-import file chats here; give their path: desk import desk-import PATH"]);
});

test("the desk command runs import, undo and export end to end", () => {
  const { base, env: home } = tempHome();
  // Never desk's own port, should a command ever fall through to serving.
  const env = { ...home, DESK_PORT: String(freePort()) };
  try {
    const fixture = join(import.meta.dir, "fixtures", "desk-import", "work-harness.jsonl");
    const imported = runDesk(["import", "desk-import", fixture, "--json"], env);
    expect(imported.code).toBe(0);
    const { batch, chats } = JSON.parse(imported.stdout);
    expect(chats.new).toBe(2);

    const exported = runDesk(["export", "--all"], env);
    expect(exported.code).toBe(0);
    expect(exported.stdout.split("\n")[1]).toContain('"source":"work-harness","id":"ws-0412"');

    expect(runDesk(["import", "undo", batch], env).stdout).toBe(`Hid 2 chats of batch ${batch}. To show them again: desk import restore ${batch}\n`);
    expect(runDesk(["export", "--all"], env).stdout.trim().split("\n")).toHaveLength(1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
