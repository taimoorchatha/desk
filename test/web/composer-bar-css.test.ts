// happy-dom doesn't lay out, so these check the rules the Chrome check in the
// commit relies on: an Ollama chat at 2304 px and in a 400 px column, dark and light.
import { expect, test } from "bun:test";
import { join } from "node:path";

const css = await Bun.file(join(import.meta.dir, "../../src/web/packages/chat-view/composer.css")).text();
const coreCss = await Bun.file(join(import.meta.dir, "../../src/web/styles.css")).text();

function ruleFor(selector: string, sheet: string): string {
  const start = sheet.indexOf(`\n${selector} {`);
  expect(start).toBeGreaterThan(-1);
  return sheet.slice(start, sheet.indexOf("}", start));
}

// The core sheet's `.hint { flex: 1 }` has a basis of 0, so the pickers and
// buttons took the row and left the hint a few characters wide.
test("the hint keeps a readable width and the bar wraps instead of squeezing it", () => {
  expect(ruleFor(".composer-bar .hint", coreCss)).toContain("flex: 1;");
  expect(ruleFor(".composer .composer-bar", css)).toContain("flex-wrap: wrap;");
  expect(ruleFor(".composer .composer-bar .hint", css)).toContain("flex: 1 1 10em;");
  expect(ruleFor(".composer .composer-bar .hint:empty", css)).toContain("flex-basis: 0;");
});

// The provider's note sat inside the pickers' inline row and wrapped narrow.
test("a model's note sits on its own line under the controls", () => {
  expect(ruleFor(".composer .composer-bar .pickers", css)).toContain("display: contents;");
  const note = css.slice(css.indexOf(".composer .composer-bar .pickers .notice"));
  expect(note).toContain("order: 1;");
  expect(note).toContain("flex: 1 0 100%;");
});
