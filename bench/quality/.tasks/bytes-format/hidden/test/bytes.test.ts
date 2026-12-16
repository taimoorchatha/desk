import { expect, test } from "bun:test";
import { fileRows } from "../src/file-list.ts";
import { formatBytes } from "../src/format.ts";

test("each unit is 1024 of the one below", () => {
  expect(formatBytes(1024)).toBe("1.0 KB");
  expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  expect(formatBytes(5 * 1024 ** 3)).toBe("5.0 GB");
  expect(formatBytes(2.25 * 1024 * 1024)).toBe("2.3 MB");
});

test("just under a unit stays in the one below", () => {
  expect(formatBytes(1023)).toBe("1023 B");
  expect(formatBytes(0)).toBe("0 B");
});

test("the file list shows the new sizes", () => {
  const day = new Date("2026-12-01T10:00:00Z");
  expect(fileRows([{ name: "photo.jpg", bytes: 3_145_728, modified: day }])).toEqual(["photo.jpg  3.0 MB  2026-12-01"]);
});
