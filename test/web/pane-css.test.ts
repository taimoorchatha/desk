// happy-dom doesn't lay out, so clipping can't be tested here. These check
// the rules the Chrome check in the commit relies on.
import { expect, test } from "bun:test";
import { join } from "node:path";

const css = await Bun.file(join(import.meta.dir, "../../src/web/packages/panes/panes.css")).text();
const coreCss = await Bun.file(join(import.meta.dir, "../../src/web/styles.css")).text();

function ruleFor(selector: string, sheet = css): string {
  const start = sheet.indexOf(`\n${selector} {`);
  expect(start).toBeGreaterThan(-1);
  return sheet.slice(start, sheet.indexOf("}", start));
}

// clip, not hidden: hidden makes the pane a scroll container, so focusing a
// short pane's composer scrolls its tabs out of reach for good.
test("a pane clips what doesn't fit without becoming a scroll container", () => {
  expect(ruleFor(".pane")).toContain("overflow: clip;");
});

test("a pane's message list may shrink below its content", () => {
  expect(ruleFor(".pane .messages")).toContain("min-height: 0;");
});

// TabMenu sets top and left when the menu opens, so the CSS sets none.
test("the tab menu is fixed, so the tab strip can't clip it", () => {
  const menu = ruleFor(".tab-menu .menu");
  expect(menu).toContain("position: fixed;");
  expect(menu).not.toMatch(/\b(top|right|bottom|left):/);
});

// UAT1-7 (WD-3): a disabled link-styled button must not look like a live link.
test("a disabled link button is muted and has no pointer", () => {
  const disabled = ruleFor("button.link:disabled", coreCss);
  expect(disabled).toContain("color: var(--muted);");
  expect(disabled).toContain("cursor: default;");
});
