// happy-dom doesn't lay out, so these check the rules the Chrome check in the
// commit relies on (UAT run TE, G224).
import { expect, test } from "bun:test";
import { join } from "node:path";

const css = await Bun.file(join(import.meta.dir, "../../src/web/packages/branches/branches.css")).text();
const coreCss = await Bun.file(join(import.meta.dir, "../../src/web/styles.css")).text();

function ruleFor(selector: string, sheet: string): string {
  const start = sheet.indexOf(`\n${selector} {`);
  expect(start).toBeGreaterThan(-1);
  return sheet.slice(start, sheet.indexOf("}", start));
}

// `.sidebar button` makes every sidebar button 100% wide and bordered; a bare
// `.branch-mark` loses to it, and the chat's title was squeezed to no width.
test("the branch mark and status link beat the sidebar's full-width button rule", () => {
  expect(ruleFor(".sidebar button", coreCss)).toContain("width: 100%;");
  const mark = ruleFor(".sidebar .branch-mark", css);
  expect(mark).toContain("width: auto;");
  expect(mark).toContain("flex: none;");
  expect(mark).toContain("border: 0;");
});

// A running branch's status shared the row with the title and took all of it.
test("the running status sits on its own line under the chat's title", () => {
  expect(ruleFor(".sidebar li:has(> .branch-status-link), .sidebar li:has(> .branch-list)", css)).toContain("flex-wrap: wrap;");
  const status = ruleFor(".sidebar .branch-status-link", css);
  expect(status).toContain("flex: 1 0 100%;");
  expect(status).toContain("border: 0;");
});

test("two branch actions on one message have a gap between them", () => {
  expect(ruleFor(".safety-action > button + button", css)).toContain("margin-left: 12px;");
});

// Unfolded, the list was a flex item beside the title and left it no width.
test("an unfolded branch list sits on its own line under the chat's title", () => {
  expect(ruleFor(".sidebar li:has(> .branch-status-link), .sidebar li:has(> .branch-list)", css)).toContain("flex-wrap: wrap;");
  const list = ruleFor(".sidebar .branch-list", css);
  expect(list).toContain("flex: 1 0 100%;");
  expect(list).toContain("min-width: 0;");
  expect(list).toContain("order: 2;");
});

// `.confirm input` is full width, for the redaction box; the form's radios must not use it.
test("the Branch form's radio buttons are inline and their own size", () => {
  expect(ruleFor(".confirm input", coreCss)).toContain("width: 100%;");
  const radio = ruleFor('.branch-files input[type="radio"]', css);
  expect(radio).toContain("display: inline;");
  expect(radio).toContain("width: auto;");
});
