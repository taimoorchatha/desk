// happy-dom doesn't lay out, so this reads the rules the browser check relies on.
import { expect, test } from "bun:test";
import { join } from "node:path";

const css = await Bun.file(join(import.meta.dir, "../../src/web/packages/settings/settings.css")).text();

// Seen 2026-12-20: ".settings-section input" was display:block and 100% wide, which put
// each checkbox on a line above its label text. A row now lays its label and switch out
// side by side, and only a wide row's text fields take the full width.
test("a Settings checkbox sits on its label's line, not on a line of its own", () => {
  const blockInputs = css.split("\n").filter((line) => /\.settings-section input[^{]*\{[^}]*display: block/.test(line));
  expect(blockInputs).toEqual([]);
  const row = css.split("\n").find((line) => line.startsWith(".settings .setting-main {"));
  expect(row).toContain("display: flex;");
  const toggle = css.split("\n").find((line) => line.startsWith('.settings .setting-main input[type="checkbox"] {'));
  expect(toggle).toContain("flex: none;");
});
