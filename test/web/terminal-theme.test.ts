// How a terminal looks (docs/spec/terminal.md, decision 9, TMK): desk's tokens,
// a readable 16-colour palette on each background, and a repaint when desk's
// theme changes.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { DARK_ANSI, followTheme, LIGHT_ANSI, terminalOptions, terminalTheme } from "../../src/web/packages/terminal/theme.ts";

const LIGHT_BG = "#fbfaf8";
const DARK_BG = "#161514";

function luminance(hex: string): number {
  const [red, green, blue] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
}
function contrast(a: string, b: string): number {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (lighter! + 0.05) / (darker! + 0.05);
}

test("every light colour reaches 4.5:1 on desk's light background", () => {
  expect(LIGHT_ANSI).toHaveLength(16);
  for (const colour of LIGHT_ANSI) expect(contrast(colour, LIGHT_BG)).toBeGreaterThanOrEqual(4.5);
});

test("every dark colour but black reaches 4.5:1 on desk's dark background; black is still told apart", () => {
  expect(DARK_ANSI).toHaveLength(16);
  DARK_ANSI.forEach((colour, at) => {
    if (at !== 0) expect(contrast(colour, DARK_BG)).toBeGreaterThanOrEqual(4.5);
  });
  expect(contrast(DARK_ANSI[0]!, DARK_BG)).toBeGreaterThan(1.5);
});

test("the palettes are sixteen different six-digit colours", () => {
  for (const palette of [LIGHT_ANSI, DARK_ANSI]) {
    expect(new Set(palette).size).toBe(16);
    for (const colour of palette) expect(colour).toMatch(/^#[0-9a-f]{6}$/);
  }
});

let page: { theme: string | null; tokens: Record<string, string>; prefersDark: boolean };
const root = { getAttribute: () => page.theme } as unknown as HTMLElement;

beforeEach(() => {
  page = { theme: null, tokens: { "--bg": LIGHT_BG, "--text": "#1f1d1a", "--accent": "#2f5fd0", "--mono": 'ui-monospace, "SF Mono", Menlo, monospace' }, prefersDark: false };
  Object.assign(globalThis as any, {
    getComputedStyle: () => ({ getPropertyValue: (name: string) => page.tokens[name] ?? "" }),
    matchMedia: (query: string) => ({ matches: query.includes("prefers-color-scheme") ? page.prefersDark : false, addEventListener() {}, removeEventListener() {} }),
  });
});
afterEach(() => {
  for (const name of ["getComputedStyle", "matchMedia"]) delete (globalThis as any)[name];
});

test("the theme takes desk's tokens, the light palette on a light page and the dark one on a dark page", () => {
  const light = terminalTheme(root);
  expect(light).toMatchObject({ background: LIGHT_BG, foreground: "#1f1d1a", cursor: "#1f1d1a", cursorAccent: LIGHT_BG, selectionBackground: "#2f5fd040" });
  expect(light.red).toBe(LIGHT_ANSI[1]!);
  expect(light.brightWhite).toBe(LIGHT_ANSI[15]!);

  page.theme = "dark";
  page.tokens = { "--bg": DARK_BG, "--text": "#ece9e4", "--accent": "#8fb0ff" };
  const dark = terminalTheme(root);
  expect(dark).toMatchObject({ background: DARK_BG, foreground: "#ece9e4" });
  expect(dark.red).toBe(DARK_ANSI[1]!);
  expect(dark.brightBlack).toBe(DARK_ANSI[8]!);
});

test("with no choice made the page follows the system, and a chosen theme wins over it", () => {
  page.prefersDark = true;
  expect(terminalTheme(root).green).toBe(DARK_ANSI[2]!);
  page.theme = "light";
  expect(terminalTheme(root).green).toBe(LIGHT_ANSI[2]!);
});

test("a selection colour that isn't a six-digit hex is used whole", () => {
  page.tokens["--accent"] = "rgb(47, 95, 208)";
  expect(terminalTheme(root).selectionBackground).toBe("rgb(47, 95, 208)");
});

test("the font is desk's mono stack at 13 px, 12 on a narrow screen, with a one-line height and no contrast lift", () => {
  expect(terminalOptions(root)).toMatchObject({
    fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
    fontSize: 13,
    lineHeight: 1,
    // The page refuses the style attributes a lift is written in, and a refused lift loses the cell's own colour.
    minimumContrastRatio: 1,
    cursorStyle: "block",
    cursorBlink: true,
    scrollback: 5000,
  });
  (globalThis as any).matchMedia = (query: string) => ({ matches: query === "(max-width: 639px)" });
  expect(terminalOptions(root).fontSize).toBe(12);
  page.tokens["--mono"] = "";
  expect(terminalOptions(root).fontFamily).toBe("ui-monospace, Menlo, monospace");
});

test("the terminal repaints when desk's theme or the system's changes, and stops when told", () => {
  let repaintOnAttribute = () => {};
  let repaintOnSystem = () => {};
  let isWatching = false;
  let systemListening = false;
  (globalThis as any).MutationObserver = class {
    constructor(callback: () => void) {
      repaintOnAttribute = callback;
    }
    observe(target: unknown, options: unknown) {
      isWatching = true;
      expect(options).toEqual({ attributes: true, attributeFilter: ["data-theme", "style"] });
    }
    disconnect() {
      isWatching = false;
    }
  };
  (globalThis as any).matchMedia = (query: string) => ({
    matches: page.prefersDark,
    addEventListener: (_type: string, callback: () => void) => {
      if (query.includes("prefers-color-scheme")) [repaintOnSystem, systemListening] = [callback, true];
    },
    removeEventListener: () => void (systemListening = false),
  });
  try {
    const term = { options: {} as { theme?: { green?: string } } };
    const stop = followTheme(term as any, root);
    expect(isWatching).toBe(true);

    page.theme = "dark";
    repaintOnAttribute();
    expect(term.options.theme!.green).toBe(DARK_ANSI[2]!);

    page.theme = null;
    page.prefersDark = false;
    repaintOnSystem();
    expect(term.options.theme!.green).toBe(LIGHT_ANSI[2]!);

    stop();
    expect([isWatching, systemListening]).toEqual([false, false]);
  } finally {
    delete (globalThis as any).MutationObserver;
  }
});

test("the viewport xterm.css paints black is made see-through, so no black frame shows round a light terminal", async () => {
  const css = await Bun.file(new URL("../../src/web/packages/terminal/terminal.css", import.meta.url)).text();
  expect(css).toMatch(/\.terminal-screen \.xterm-viewport \{ background-color: transparent; \}/);
});
