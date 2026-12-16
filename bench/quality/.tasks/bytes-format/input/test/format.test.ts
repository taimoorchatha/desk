import { expect, test } from "bun:test";
import { formatBytes } from "../src/format.ts";

test("sizes read in the biggest whole unit, with one decimal", () => {
  expect(formatBytes(1536)).toBe("1.5 KB");
});

test("small files stay in bytes", () => {
  expect(formatBytes(512)).toBe("512 B");
});
