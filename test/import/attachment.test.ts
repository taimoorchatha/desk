import { expect, test } from "bun:test";
import { join } from "node:path";
import { addAttachment } from "../../src/import/attachment.ts";
import type { ImportedItem } from "../../src/import/form.ts";

const folder = join("/exports", "work");
type Message = Extract<ImportedItem, { kind: "message" }>;
const message = (): Message => ({ kind: "message", role: "user", text: "see attached" });
const line = (extra: object) => ({ type: "attachment" as const, chat: "c", message: "m1", name: "a.png", ...extra });

test("a path inside the folder is kept as an absolute path, and the file is not opened", () => {
  const target = message();
  const problem = addAttachment(target, line({ path: "files/a.png", mime: "image/png" }), folder);
  expect(problem).toBeUndefined();
  expect(target.files).toEqual([{ name: "a.png", mime: "image/png", from: { path: join(folder, "files", "a.png") } }]);
});

test("base64 wins over a path and a missing mime becomes octet-stream", () => {
  const target = message();
  addAttachment(target, line({ path: "files/a.png", base64: "AAAA" }), folder);
  expect(target.files).toEqual([{ name: "a.png", mime: "application/octet-stream", from: { base64: "AAAA" } }]);
});

test("a path that climbs out of the folder, or is absolute elsewhere, is left out with a problem", () => {
  for (const path of ["../secret.txt", "files/../../secret.txt", "/etc/passwd"]) {
    const target = message();
    expect(addAttachment(target, line({ path }), folder)).toContain("outside the file's folder");
    expect(target.files).toEqual([{ name: "a.png", mime: "application/octet-stream", from: { missing: path } }]);
  }
});

test("a name that only starts with two dots is still inside", () => {
  const target = message();
  expect(addAttachment(target, line({ path: "..notes/a.png" }), folder)).toBeUndefined();
});

test("an attachment on a message the chat doesn't have is a problem", () => {
  expect(addAttachment(undefined, line({ path: "a.png" }), folder)).toContain("m1");
});
