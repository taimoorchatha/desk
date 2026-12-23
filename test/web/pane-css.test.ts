// happy-dom doesn't lay out, so clipping can't be tested here. These check
// the rules the Chrome check in the commit relies on.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { contrast, hexTokens, resolve } from "./contrast.ts";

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

// #107: with three panes the focused one shows at a glance, in both themes
// and in forced colours, not by a 1 px line on top.
test("the focused pane is framed in the focus colour all round, with a tinted tab strip, and the others are muted", () => {
  expect(ruleFor(".panes.split > .pane")).toContain("border-width: 2px;");
  expect(ruleFor(".panes.split > .pane.focused")).toContain("border-color: var(--focus);");
  expect(ruleFor(".panes.split > .pane.focused > .tabs")).toContain("background: var(--user-bg);");
  expect(ruleFor(".panes.split > .pane:not(.focused) .tab.active > button")).toContain("color: var(--muted);");
  expect(css).not.toContain("border-top-color");
});

test("the frame stands out from the other panes' borders in light and dark", () => {
  const light = hexTokens(coreCss.slice(coreCss.indexOf(":root {"), coreCss.indexOf("/* The page follows")));
  const darkBlock = coreCss.slice(coreCss.indexOf(':root[data-theme="dark"] {'), coreCss.indexOf(":root { color-scheme"));
  const dark = { ...light, ...hexTokens(darkBlock) };
  for (const tokens of [light, dark]) expect(contrast(resolve(tokens, "focus"), resolve(tokens, "border"))).toBeGreaterThanOrEqual(3);
});

test("in forced colours the frame takes the system's highlight", () => {
  const forced = css.slice(css.indexOf("@media (forced-colors: active) {"));
  expect(forced).toContain(".panes.split > .pane.focused { border-color: Highlight; }");
  expect(forced).toContain(".panes.split > .pane { border-color: GrayText; }");
});

// A divider straddles the line between two panes, over both panes' 2 px
// borders, so a painted divider hid the focused frame on every side that meets
// another pane. It is see-through until hovered; the borders draw the line.
test("a divider is see-through, so the focused pane's frame shows on every side", () => {
  expect(ruleFor(".divider")).toContain("background: transparent;");
  expect(ruleFor(".divider:hover")).toContain("background: var(--accent);");
});
