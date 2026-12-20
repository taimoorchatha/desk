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

// The list is taller than a laptop's window: without its own scroll, its last
// sections showed only at the very bottom of a long section.
test("on a wide screen the section list scrolls on its own, no taller than the page", () => {
  expect(ruleFor(wide!, "div.settings")).toContain("container-type: size;");
  const nav = ruleFor(wide!, ".settings-nav");
  expect(nav).toContain("max-height: 100cqh;");
  expect(nav).toContain("overflow-y: auto;");
});
