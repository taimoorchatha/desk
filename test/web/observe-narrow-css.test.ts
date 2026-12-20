// happy-dom doesn't lay out, so these check the rules a Chrome check at
// 375×667, 390×844, 600, 700 and 1280 px relied on: the meter's menu, the only
// way into observational memory's rows, stays on screen and tappable, and the
// Observations panel never pushes the composer off a phone's screen.
import { expect, test } from "bun:test";
import { join } from "node:path";

const meterCss = await Bun.file(join(import.meta.dir, "../../src/web/packages/compaction/meter.css")).text();
const panelCss = await Bun.file(join(import.meta.dir, "../../src/web/packages/observe/panel.css")).text();

function ruleFor(selector: string, sheet: string): string {
  const start = sheet.indexOf(`\n${selector} {`);
  expect(start).toBeGreaterThan(-1);
  return sheet.slice(start, sheet.indexOf("}", start));
}

// Hung from the meter and opening leftwards, it ran to x -269 on a phone,
// and under the sidebar beside a 460 px chat.
test("the meter's menu hangs from the composer bar and is never wider than it", () => {
  expect(ruleFor(".composer .composer-bar", meterCss)).toContain("position: relative;");
  expect(ruleFor(".context-meter-menu", meterCss)).not.toContain("position:");
  const menu = ruleFor(".compact-menu", meterCss);
  expect(menu).toContain("right: 0;");
  expect(menu).toContain("max-width: min(320px, 100%);");
  expect(menu).toContain("box-sizing: border-box;");
});

// The text alone was capped at 40vh and the panel couldn't shrink, so at
// 375×667 the textarea went from y 509 to 649 and Send off the screen.
test("the Observations panel is capped as a share of the column, shrinks, and scrolls its text", () => {
  const panel = ruleFor(".observations-panel", panelCss);
  expect(panel).toContain("min-height: 0;");
  expect(panel).toContain("max-height: 40%;");
  const text = ruleFor(".observations-text", panelCss);
  expect(text).toContain("flex: 1 1 auto;");
  expect(text).toContain("min-height: 0;");
  expect(text).toContain("overflow: auto;");
  expect(text).not.toContain("max-height");
});
