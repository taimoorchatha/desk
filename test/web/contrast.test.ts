import { expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";
import { contrast, failures, hexTokens, resolve, WEB_DIR } from "./contrast.ts";

const css = await Bun.file(join(WEB_DIR, "styles.css")).text();
const lightBlock = css.slice(css.indexOf(":root {"), css.indexOf("/* The page follows"));
const systemDarkBlock = css.slice(css.indexOf("@media (prefers-color-scheme: dark)"), css.indexOf(':root[data-theme="dark"] {'));
const chosenDarkBlock = css.slice(css.indexOf(':root[data-theme="dark"] {'), css.indexOf(":root { color-scheme"));
const light = hexTokens(lightBlock);
const dark = { ...light, ...hexTokens(systemDarkBlock) };

test("every text colour reads at 4.5:1 on every surface in light mode", () => {
  expect(failures(light)).toEqual([]);
});

test("every text colour reads at 4.5:1 on every surface in dark mode", () => {
  expect(failures(dark)).toEqual([]);
});

// A literal colour in a rule can't be checked against the tokens, and it
// ignores the theme: the diff's green was 3.02:1 on dark code blocks.
test("no CSS file outside the tokens names a colour literally", async () => {
  const offenders: string[] = [];
  for await (const file of new Glob("**/*.css").scan(WEB_DIR)) {
    // The token lists are the one place a literal colour belongs: rules whose body starts with a "--name:".
    const text = (await Bun.file(join(WEB_DIR, file)).text()).replace(/[^{}]*\{\s*--[\w-]+:[^}]*\}/g, "");
    if (/#[0-9a-fA-F]{3,8}\b/.test(text)) offenders.push(file);
  }
  expect(offenders).toEqual([]);
});

test("a chosen Dark has the same tokens as the system's dark", () => {
  expect(hexTokens(chosenDarkBlock)).toEqual(hexTokens(systemDarkBlock));
});

test("links take the accent, not the browser's blue", () => {
  expect(css).toContain("\na { color: var(--accent); }");
});

test("keyboard focus shows a ring, and the tree and palette never hide theirs", async () => {
  expect(css).toContain(":focus-visible { outline: 2px solid var(--focus);");
  const tree = await Bun.file(join(WEB_DIR, "packages/branches/branches.css")).text();
  expect(tree).toContain('.branch-tree [role="tree"]:focus-visible { outline: 2px solid var(--focus);');
  const palette = await Bun.file(join(WEB_DIR, "packages/palette/palette.css")).text();
  expect(palette).not.toContain("focus-visible { outline: none; }");
});

test("the selected branch row keeps its muted text at 4.5:1 by not sitting on --border", async () => {
  const tree = await Bun.file(join(WEB_DIR, "packages/branches/branches.css")).text();
  const selected = tree.split("\n").find((line) => line.includes('aria-selected="true"'))!;
  expect(selected).toContain("background: var(--sunken)");
});

test("inside a red banner, links, buttons and errors take the banner's colour and the focus ring shows on red", () => {
  expect(css).toContain(".banner.danger button.link, .banner.danger a, .banner.danger .error { color: inherit;");
  expect(css).toContain(".banner.danger :focus-visible { outline-color: var(--bg); }");
  expect(contrast(resolve(light, "bg"), resolve(light, "danger"))).toBeGreaterThanOrEqual(4.5);
  expect(contrast(resolve(dark, "bg"), resolve(dark, "danger"))).toBeGreaterThanOrEqual(4.5);
});

test("a text field with no style of its own takes the surface, so its placeholder keeps 4.5:1", () => {
  expect(css).toContain(":where(input:not([type=checkbox]):not([type=radio]), textarea, select) { background-color: var(--surface); color: var(--text); }");
  expect(contrast(resolve(light, "muted"), resolve(light, "surface"))).toBeGreaterThanOrEqual(4.5);
  expect(contrast(resolve(dark, "muted"), resolve(dark, "surface"))).toBeGreaterThanOrEqual(4.5);
});
