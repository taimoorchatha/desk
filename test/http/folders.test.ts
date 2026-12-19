// The folder picker's listing: subfolders only, never desk's own data, at
// most 500, and refusals in plain words.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { listFolders, MAX_ENTRIES } from "../../src/workspace/browse.ts";
import { startDesk } from "./server.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "folders-")));
const home = join(base, "home");
const saved = { home: process.env.HOME, deskHome: config.home };
let desk: ReturnType<typeof startDesk>;

beforeAll(() => {
  for (const folder of ["work/app/.git", "work/Beta", "work/alpha", "work/.cache", "desk-data/x", "big", "locked", "nums/v10", "nums/v2", "spaced/proj", "spaced/proj /inner"]) mkdirSync(join(home, folder), { recursive: true });
  writeFileSync(join(home, "work", "notes.txt"), "secret");
  symlinkSync(join(home, "work", "alpha"), join(home, "work", "to-alpha"));
  symlinkSync(join(home, "desk-data"), join(home, "work", "to-data"));
  symlinkSync(join(home, "work", "notes.txt"), join(home, "work", "to-file"));
  for (let i = 0; i < MAX_ENTRIES + 20; i++) mkdirSync(join(home, "big", `f${String(i).padStart(3, "0")}`));
  chmodSync(join(home, "locked"), 0o000);
  process.env.HOME = home;
  config.home = join(home, "desk-data");
  desk = startDesk();
});

afterAll(() => {
  desk.stop();
  chmodSync(join(home, "locked"), 0o700);
  process.env.HOME = saved.home;
  config.home = saved.deskHome;
});

const list = (path?: string) => desk.api(path === undefined ? "/api/folders" : `/api/folders?path=${encodeURIComponent(path)}`);

test("it lists only subfolders, visible first and by name, with git and link marks; never a file", async () => {
  const res = await list(join(home, "work"));
  const body = await res.json();
  expect(body.path).toBe(join(home, "work"));
  expect(body.parent).toBe(home);
  expect(body.more).toBe(false);
  expect(body.entries).toEqual([
    { name: "alpha", git: false, hidden: false },
    { name: "app", git: true, hidden: false },
    { name: "Beta", git: false, hidden: false },
    { name: "to-alpha", git: false, hidden: false, link: true },
    { name: "to-data", git: false, hidden: false, link: true, own: true },
    { name: ".cache", git: false, hidden: true },
  ]);
  expect(JSON.stringify(body)).not.toContain("notes");
});

test("with no path it lists home, where desk's data folder is greyed, and ~ means home", async () => {
  const body = await (await list()).json();
  expect(body.path).toBe(home);
  expect(body.entries.find((entry: { name: string }) => entry.name === "desk-data")).toEqual({ name: "desk-data", git: false, hidden: false, own: true });
  expect((await (await list("~/work")).json()).path).toBe(join(home, "work"));
});

test("desk's own data can't be listed, directly or through a link", async () => {
  for (const path of [join(home, "desk-data"), join(home, "desk-data", "x"), join(home, "work", "to-data")]) {
    const res = await list(path);
    expect([res.status, await res.text()]).toEqual([400, `${path} is desk's own data`]);
  }
});

test("numbers in names sort as numbers, as a person reads them", async () => {
  const body = await (await list(join(home, "nums"))).json();
  expect(body.entries.map((entry: { name: string }) => entry.name)).toEqual(["v2", "v10"]);
});

test("a folder whose name ends in a space opens as itself, not its neighbour", async () => {
  const body = await (await list(join(home, "spaced", "proj "))).json();
  expect(body.path).toBe(join(home, "spaced", "proj "));
  expect(body.entries.map((entry: { name: string }) => entry.name)).toEqual(["inner"]);
  expect((await (await list("  ")).json()).path).toBe(home);
});

// localeCompare with options builds a collator per call, 10 to 45 times slower
// in Bun, and the listing blocks desk: 20,000 subfolders held every tab 1.5 s.
test("the sort shares one collator instead of calling localeCompare per pair", () => {
  const real = String.prototype.localeCompare;
  let calls = 0;
  String.prototype.localeCompare = function (this: string, ...args: any[]) {
    calls++;
    return real.apply(this, args as any);
  } as any;
  try {
    listFolders(join(home, "big"));
  } finally {
    String.prototype.localeCompare = real;
  }
  expect(calls).toBe(0);
});

test("a link is listed at its real path", async () => {
  const body = await (await list(join(home, "work", "to-alpha"))).json();
  expect(body.path).toBe(join(home, "work", "alpha"));
});

test("at most 500 entries, and more says some were left out", async () => {
  const body = await (await list(join(home, "big"))).json();
  expect(body.entries).toHaveLength(MAX_ENTRIES);
  expect(body.entries[0].name).toBe("f000");
  expect(body.more).toBe(true);
});

test("bad paths are refused in plain words", async () => {
  const cases: [string, string][] = [
    ["work", `a folder path must be absolute, got "work"`],
    [join(home, "gone"), `${join(home, "gone")} doesn't exist`],
    [join(home, "work", "notes.txt"), `${join(home, "work", "notes.txt")} is not a folder`],
    [`${home}/\u202ework`, "a folder path can't hold control or invisible characters"],
  ];
  if (process.getuid?.() !== 0) cases.push([join(home, "locked"), `desk can't open ${join(home, "locked")}: no access`]);
  for (const [path, text] of cases) {
    const res = await list(path);
    expect([res.status, await res.text()]).toEqual([400, text]);
  }
});

test("the listing needs a signed-in session, like every other route", async () => {
  const outsider = startDesk({ signedIn: false });
  try {
    const res = await outsider.api("/api/folders");
    expect(res.status).not.toBe(200);
    expect(await res.text()).not.toContain("work");
  } finally {
    outsider.stop();
  }
});
