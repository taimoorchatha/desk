// happy-dom doesn't lay out, so this reads the rules the browser check relies on.
import { expect, test } from "bun:test";
import { join } from "node:path";

const css = await Bun.file(join(import.meta.dir, "../../src/web/packages/settings/defaults.css")).text();

// Seen 2026-12-20: ".settings-section input" is display:block and 100% wide, which put
// each checkbox on a line above its label text. A later, more specific rule undoes it.
test("a Settings checkbox or radio sits inline, left of its label text", () => {
  const rule = css.split("\n").find((line) => line.includes(".settings-section input[type=checkbox]"));
  expect(rule).toBeDefined();
  expect(rule).toContain(".settings-section input[type=radio]");
  expect(rule).toContain("display: inline;");
  expect(rule).toContain("width: auto;");
});
