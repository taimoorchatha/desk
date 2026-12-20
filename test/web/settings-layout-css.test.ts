// happy-dom doesn't lay out, so these read the rules a browser check found missing
// (Chrome at 1280x800 and 375x740, 2026-12-20).
import { expect, test } from "bun:test";
import { join } from "node:path";

const css = await Bun.file(join(import.meta.dir, "../../src/web/packages/settings/settings.css")).text();
const [wide] = css.split("@media (max-width: 760px)");
const ruleFor = (part: string, selector: string) => part.split("\n").find((line) => line.trim().startsWith(`${selector} {`)) ?? "";

test("a long path in a row's label wraps before the control instead of running under it", () => {
  expect(ruleFor(wide!, ".settings .setting-label")).toContain("overflow-wrap: anywhere;");
});
