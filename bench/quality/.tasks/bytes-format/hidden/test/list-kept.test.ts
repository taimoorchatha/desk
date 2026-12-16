import { expect, test } from "bun:test";
import { formatDate } from "../src/format.ts";
import { bySize } from "../src/sort.ts";

test("files sort biggest first, ties by name", () => {
  const day = new Date(0);
  const sorted = bySize([{ name: "b", bytes: 1, modified: day }, { name: "c", bytes: 9, modified: day }, { name: "a", bytes: 1, modified: day }]);
  expect(sorted.map((entry) => entry.name)).toEqual(["c", "a", "b"]);
});

test("dates show as the day only", () => {
  expect(formatDate(new Date("2026-03-04T23:00:00Z"))).toBe("2026-03-04");
});
