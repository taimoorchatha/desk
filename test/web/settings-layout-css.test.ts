// happy-dom doesn't lay out, so these read the rules a browser check found missing
// (Chrome at 1280x800 and 375x740, 2026-12-20).
import { expect, test } from "bun:test";
import { join } from "node:path";

const css = await Bun.file(join(import.meta.dir, "../../src/web/packages/settings/settings.css")).text();
const [wide, narrow] = css.split("@media (max-width: 760px)");
const ruleFor = (part: string, selector: string) => part.split("\n").find((line) => line.trim().startsWith(`${selector} {`)) ?? "";

test("a long path in a row's label wraps before the control instead of running under it", () => {
  expect(ruleFor(wide!, ".settings .setting-label")).toContain("overflow-wrap: anywhere;");
});

// The list is taller than a laptop's window: without its own scroll, its last
// sections showed only at the very bottom of a long section.
test("on a wide screen the section list scrolls on its own, no taller than the page", () => {
  const page = ruleFor(wide!, "div.settings");
  expect(page).toContain("container-type: size;");
  // A size container has a fixed height, which its grid rows would otherwise
  // stretch to fill: on a phone, a 100 px gap opened under the select.
  expect(page).toContain("align-content: start;");
  const nav = ruleFor(wide!, ".settings-nav");
  expect(nav).toContain("max-height: 100cqh;");
  expect(nav).toContain("overflow-y: auto;");
});

// docs/spec/mobile.md decision 16 and G601: Settings' sections are a select at 375 px.
test("on a narrow screen the list and filter give way to the select", () => {
  expect(ruleFor(wide!, ".settings-picker")).toContain("display: none;");
  expect(ruleFor(narrow!, ".settings-filter, .settings-groups")).toContain("display: none;");
  expect(ruleFor(narrow!, ".settings-picker")).toContain("display: block;");
});
