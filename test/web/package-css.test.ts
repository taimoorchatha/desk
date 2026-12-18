import { expect, test } from "bun:test";
import { join } from "node:path";

const web = join(import.meta.dir, "../../src/web");

// What the browser would load for one entry point: its JS imports pull in
// only the CSS of the packages that entry reaches.
async function cssOf(entry: string): Promise<string> {
  const built = await Bun.build({ entrypoints: [join(web, entry)], target: "browser", throw: false });
  expect(built.success).toBe(true);
  const sheets = built.outputs.filter((output) => output.path.endsWith(".css"));
  return (await Promise.all(sheets.map((sheet) => sheet.text()))).join("\n");
}

test("each package brings its own CSS, and only its own", async () => {
  const connect = await cssOf("packages/connect.tsx");
  const timeline = await cssOf("packages/tools.tsx");
  const panes = await cssOf("packages/panes/shell.tsx");
  expect(connect).toContain(".connect label");
  expect(timeline).toContain(".step summary");
  expect(panes).toContain(".tab-menu .menu");
  expect(connect).not.toContain(".step summary");
  expect(timeline).not.toContain(".tab-menu");
  expect(panes).not.toContain(".connect label");
});

test("the core sheet holds none of those packages' rules", async () => {
  const core = await Bun.file(join(web, "styles.css")).text();
  for (const selector of [".connect ", ".step ", ".step summary", ".diff .add", ".pane {", ".tab-menu", ".divider", ".drop-hint", ".timeline .fold"]) {
    expect(core).not.toContain(selector);
  }
});
