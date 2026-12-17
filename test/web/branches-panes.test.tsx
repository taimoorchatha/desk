// Tabs and panes for branches: what a tab says, and two branches side by side.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { browserOn, forked } from "./branches-kit.tsx";

browserOn("#t-t2");

test("a branch's tab names its chat and the branch, and the first thread's tab only the chat", () => {
  const html = renderToStaticMarkup(<App store={forked()} />);
  expect(html).toContain('title="Pick a pet name ⑂ dog names"');
  (globalThis as any).location.hash = "#t-t1";
  expect(renderToStaticMarkup(<App store={forked()} />)).toContain('title="Pick a pet name"');
});

test("a long label keeps both ends, with the whole text as the tab's title", () => {
  const long = `${"a".repeat(30)}${"z".repeat(30)}`;
  const html = renderToStaticMarkup(<App store={forked(long)} />);
  expect(html).toContain(`title="Pick a pet name ⑂ ${long}"`);
  expect(html).toContain(`>Pick a pet name ⑂ a…${"z".repeat(20)}</button>`);
});
