import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyTally, FILE_LIMITS, keepFile, type FileStep } from "../../src/import/files.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "desk-import-files-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PNG = Buffer.from("\x89PNG fake image bytes");
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

// A source folder holding a.png and notes.txt, a secret beside it, and a fresh store.
function setUp(name: string, limits = FILE_LIMITS): { source: string; outside: string; step: FileStep } {
  const folder = join(scratch, name);
  const source = join(folder, "source");
  mkdirSync(join(source, "media"), { recursive: true });
  writeFileSync(join(source, "media", "a.png"), PNG);
  writeFileSync(join(source, "notes.txt"), "notes");
  const outside = join(folder, "secret.txt");
  writeFileSync(outside, "SECRET");
  return { source, outside, step: { root: source, store: join(folder, "store"), limits, home: scratch, hidden: [], tally: emptyTally() } };
}

test("base64 bytes are stored once by their sha256, however many messages name them", async () => {
  const { step } = setUp("base64");
  const ref = { name: "screenshot.png", mime: "image/png", from: { base64: PNG.toString("base64") } };
  const first = await keepFile(step, ref);
  const second = await keepFile(step, { ...ref, name: "again.png" });

  expect(first).toEqual({ name: "screenshot.png", mime: "image/png", bytes: PNG.length, sha256: sha(PNG) });
  expect(second.sha256).toBe(sha(PNG));
  expect(readdirSync(step.store!)).toEqual([sha(PNG)]);
  expect(readFileSync(join(step.store!, sha(PNG)))).toEqual(PNG);
  expect(step.tally).toEqual({ kept: 2, bytes: PNG.length, tooLarge: 0, otherType: 0, missing: 0, outside: 0 });
});

test("a file inside the source is copied by its real path", async () => {
  const { source, step } = setUp("inside");
  const kept = await keepFile(step, { name: "a.png", mime: "image/png", from: { path: join(source, "media", "a.png") } });
  expect(kept.sha256).toBe(sha(PNG));
  expect(readFileSync(join(step.store!, sha(PNG)))).toEqual(PNG);
});

test("a path or a link that leads out of the source is refused, and nothing is read", async () => {
  const { source, outside, step } = setUp("outside");
  symlinkSync(outside, join(source, "media", "link.png"));
  symlinkSync(join(outside, ".."), join(source, "up"));
  const refs = [join(source, "media", "link.png"), join(source, "..", "secret.txt"), join(source, "up", "secret.txt"), join(source, "media")];
  for (const path of refs) {
    expect(await keepFile(step, { name: "x.txt", mime: "text/plain", from: { path } })).toEqual({ name: "x.txt", mime: "text/plain", bytes: 0 });
  }
  expect(step.tally.outside).toBe(4);
  expect(existsSync(step.store!)).toBe(false);
});

test("a missing file stays a reference by name", async () => {
  const { source, step } = setUp("missing");
  await keepFile(step, { name: "gone.png", mime: "image/png", from: { path: join(source, "gone.png") } });
  await keepFile(step, { name: "elsewhere.png", mime: "image/png", from: { missing: "blob:sha256:00" } });
  expect(step.tally.missing).toBe(2);
});

test("only images, PDFs and text are kept; the type's case and parameters don't matter", async () => {
  const { step } = setUp("types");
  const base64 = Buffer.from("<b>hi</b>").toString("base64");
  const html = await keepFile(step, { name: "page.html", mime: "text/html", from: { base64 } });
  const text = await keepFile(step, { name: "notes.txt", mime: "Text/Plain; charset=utf-8", from: { base64 } });
  expect(html).toEqual({ name: "page.html", mime: "text/html", bytes: 9 });
  expect(text.mime).toBe("text/plain");
  expect(text.sha256).toBe(sha("<b>hi</b>"));
  expect(step.tally.otherType).toBe(1);
});

test("a name or type longer than 255 characters is cut there", async () => {
  const { step } = setUp("long");
  const base64 = Buffer.from("x").toString("base64");
  const kept = await keepFile(step, { name: "n".repeat(1000), mime: `text/${"x".repeat(1000)}`, from: { base64 } });
  expect(kept.name).toHaveLength(255);
  expect(kept.mime).toHaveLength(255);
});

test("a file over the file limit, or past the batch limit, stays a reference with its size", async () => {
  const { step } = setUp("limits", { file: 10, batch: 15 });
  const of = (text: string) => ({ name: "t.txt", mime: "text/plain", from: { base64: Buffer.from(text).toString("base64") } });
  expect(await keepFile(step, of("eleven char"))).toEqual({ name: "t.txt", mime: "text/plain", bytes: 11 });
  expect((await keepFile(step, of("ten chars!"))).sha256).toBeDefined();
  expect(await keepFile(step, of("six ch"))).toEqual({ name: "t.txt", mime: "text/plain", bytes: 6 });
  // A file already stored adds nothing to the batch.
  expect((await keepFile(step, of("ten chars!"))).sha256).toBeDefined();
  expect(step.tally).toEqual({ kept: 2, bytes: 10, tooLarge: 2, otherType: 0, missing: 0, outside: 0 });
});

test("a check measures without copying", async () => {
  const { source, step } = setUp("check");
  const check: FileStep = { ...step, store: undefined };
  const kept = await keepFile(check, { name: "a.png", mime: "image/png", from: { path: join(source, "media", "a.png") } });
  expect(kept).toEqual({ name: "a.png", mime: "image/png", bytes: PNG.length });
  expect(check.tally).toMatchObject({ kept: 1, bytes: PNG.length });
  expect(existsSync(step.store!)).toBe(false);
});
