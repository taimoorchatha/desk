import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { AppearanceSection } from "../../src/web/packages/settings/appearance.tsx";
import { definePackage, register, unregister, type Theme } from "../../src/web/slots.tsx";
import { applyTheme, contributedThemes, useThemeApplier } from "../../src/web/theme.ts";
import { hexTokens, WEB_DIR } from "./contrast.ts";
import { installDom } from "./dom.ts";
import { join } from "node:path";

const SEA: Theme = { id: "sea", title: "Sea", tokens: { light: { "--bg": "#e0f2f1", "--accent": "#00695c" }, dark: { "--bg": "#00251f", "--accent": "#80cbc4" } } };

const css = await Bun.file(join(WEB_DIR, "styles.css")).text();
const lightTokens = hexTokens(css.slice(css.indexOf(":root {"), css.indexOf("/* The page follows")));
const darkTokens = { ...lightTokens, ...hexTokens(css.slice(css.indexOf(':root[data-theme="dark"] {'), css.indexOf(":root { color-scheme"))) };

const realFetch = globalThis.fetch;
let dom: ReturnType<typeof installDom>;
let stored: Record<string, string>;
beforeEach(() => {
  // A page another test file left mounted wakes up when this file's act runs, and asks for /api/status.
  globalThis.fetch = (async () => new Response("", { status: 500 })) as unknown as typeof fetch;
  dom = installDom();
  // The page's own tokens from styles.css, under what a theme set on <html>.
  (globalThis as any).getComputedStyle = (root: any) => ({
    getPropertyValue: (name: string) => root.style[name] ?? (root.attributes["data-theme"] === "dark" ? darkTokens : lightTokens)[name.slice(2)] ?? "",
  });
  stored = {};
  (globalThis as any).localStorage = { getItem: (key: string) => stored[key] ?? null, setItem: (key: string, value: string) => (stored[key] = value) };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  unregister("sea-pack");
  delete (globalThis as any).localStorage;
  delete (globalThis as any).getComputedStyle;
  dom.uninstall();
});

const html = () => (globalThis as any).document.documentElement;

test("Light and Dark set data-theme, and System takes it off so the page follows the device", () => {
  applyTheme(html(), "dark", [], false);
  expect(html().attributes["data-theme"]).toBe("dark");
  applyTheme(html(), "light", [], true);
  expect(html().attributes["data-theme"]).toBe("light");
  applyTheme(html(), "system", [], true);
  expect(html().attributes["data-theme"]).toBeUndefined();
});

test("a contributed theme sets its tokens for the device's scheme, and the next choice removes them", () => {
  applyTheme(html(), "sea", [SEA], true);
  expect(html().attributes["data-theme"]).toBe("dark");
  expect(html().style["--bg"]).toBe("#00251f");
  applyTheme(html(), "sea", [SEA], false);
  expect(html().style["--accent"]).toBe("#00695c");
  applyTheme(html(), "light", [SEA], false);
  expect(html().style["--bg"]).toBeUndefined();
});

test("a theme can set only custom properties", () => {
  const sneaky: Theme = { ...SEA, tokens: { light: { "--bg": "#fff", "background-image": "url(https://x.test/a.png)", position: "fixed" }, dark: {} } };
  applyTheme(html(), "sea", [sneaky], false);
  expect(html().style["--bg"]).toBe("#fff");
  expect(html().style["background-image"]).toBeUndefined();
  expect(html().style.position).toBeUndefined();
});

test("a theme that would hide a guard-rail warning is refused, and the page follows System", () => {
  const warn = console.warn;
  console.warn = () => {};
  const hides = (light: Record<string, string>): Theme => ({ id: "hide", title: "Hide", tokens: { light, dark: light } });
  // --danger the same as --bg: the YOLO badge's label is 1:1 on its red.
  applyTheme(html(), "hide", [hides({ "--danger": "#fbfaf8", "--warn-bg": "#1f1d1a" })], false);
  expect(html().attributes["data-theme"]).toBeUndefined();
  expect(html().style["--danger"]).toBeUndefined();
  // A pastel pair that is under AA, written as rgb().
  applyTheme(html(), "hide", [hides({ "--bg": "#fff8f6", "--danger": "rgb(229, 115, 115)" })], false);
  expect(html().attributes["data-theme"]).toBeUndefined();
  // A value that is not a colour for a token the guard rails draw with.
  applyTheme(html(), "hide", [hides({ "--danger": "var(--bg)" })], false);
  expect(html().attributes["data-theme"]).toBeUndefined();
  console.warn = warn;
  applyTheme(html(), "sea", [SEA], false);
  expect(html().attributes["data-theme"]).toBe("light");
});

test("a choice whose package is off falls back to System", () => {
  applyTheme(html(), "sea", [], true);
  expect(html().attributes["data-theme"]).toBeUndefined();
});

test("a theme missing its id, title or tokens is left out of the list", () => {
  register(definePackage({ id: "sea-pack", slots: { theme: [SEA, { id: "no-title", tokens: {} }, { title: "No id", tokens: {} }, { id: "bare", title: "Bare" }] } }));
  expect(contributedThemes().map((theme) => theme.id)).toEqual(["sea"]);
});

// What App does, without the status check around it.
function Page() {
  useThemeApplier();
  return <AppearanceSection />;
}

async function mount() {
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<Page />));
  return root;
}

function radios(): any[] {
  const found: any[] = [];
  const walk = (node: any) => {
    if (node.tagName === "input") found.push(node);
    node.childNodes?.forEach(walk);
  };
  walk(dom.container);
  return found;
}
const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

test("Appearance lists System, Light, Dark and a contributed theme; picking one applies it and is remembered", async () => {
  register(definePackage({ id: "sea-pack", slots: { theme: SEA } }));
  const root = await mount();
  expect(dom.container.textContent).toContain("Appearance");
  for (const title of ["System", "Light", "Dark", "Sea"]) expect(dom.container.textContent).toContain(title);

  await act(async () => props(radios()[2]).onChange());
  expect(stored["desk.theme"]).toBe("dark");
  expect(html().attributes["data-theme"]).toBe("dark");
  expect(props(radios()[2]).checked).toBe(true);

  await act(async () => props(radios()[3]).onChange());
  expect(stored["desk.theme"]).toBe("sea");
  expect(html().style["--bg"]).toBe("#e0f2f1");
  await act(async () => root.unmount());
});

test("the saved choice is applied when the page loads", async () => {
  stored["desk.theme"] = "light";
  const root = await mount();
  expect(html().attributes["data-theme"]).toBe("light");
  expect(props(radios()[1]).checked).toBe(true);
  await act(async () => root.unmount());
});
