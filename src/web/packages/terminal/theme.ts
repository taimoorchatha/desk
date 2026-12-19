// How a terminal looks (docs/spec/terminal.md, decision 9): colours from
// desk's tokens, a 16-colour palette for each of desk's light and dark
// backgrounds, desk's monospace font. The page's colours are CSS variables,
// but xterm.js needs real values, so they are read when a terminal opens and
// again whenever desk's theme changes.
import type { ITheme, Terminal } from "@xterm/xterm";

// Chosen for contrast on #fbfaf8 and #161514. Every colour but black on dark
// reaches 4.5:1 against its background. xterm.js can't lift the rest: see minimumContrastRatio below.
export const LIGHT_ANSI = [
  "#1f1d1a", "#b3261e", "#2e7d32", "#7a5900", "#2f5fd0", "#9b2fae", "#00696f", "#57534b",
  "#6b665e", "#c4281c", "#1f7a34", "#8a6100", "#2450c0", "#a8349a", "#0b6e7a", "#3d3a35",
];
export const DARK_ANSI = [
  "#4a4640", "#f2706b", "#7bd88a", "#e5c07b", "#8fb0ff", "#d7a1f0", "#6fd3d6", "#d4d0c8",
  "#8f8a82", "#ff8a84", "#98e8a5", "#f0d28f", "#aec6ff", "#e4b8f7", "#8fe3e6", "#ffffff",
];
const ANSI_NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;

const FALLBACK_MONO = "ui-monospace, Menlo, monospace";
const NARROW_SCREEN = "(max-width: 639px)";

function isDarkPage(root: HTMLElement): boolean {
  const chosen = root.getAttribute("data-theme");
  if (chosen) return chosen === "dark";
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
}

// The accent at 25% as a selection colour; any other form of colour is used whole.
function selectionOf(accent: string): string {
  const isHex = /^#[0-9a-f]{6}$/i.test(accent);
  return isHex ? `${accent}40` : accent;
}

export function terminalTheme(root: HTMLElement = document.documentElement): ITheme {
  const style = getComputedStyle(root);
  const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const isDark = isDarkPage(root);
  const ansi = isDark ? DARK_ANSI : LIGHT_ANSI;
  const background = token("--bg", isDark ? "#161514" : "#fbfaf8");
  const foreground = token("--text", isDark ? "#ece9e4" : "#1f1d1a");
  const accent = token("--accent", isDark ? "#8fb0ff" : "#2f5fd0");
  const theme: ITheme = { background, foreground, cursor: foreground, cursorAccent: background, selectionBackground: selectionOf(accent) };
  ANSI_NAMES.forEach((name, at) => {
    theme[name] = ansi[at];
    theme[`bright${name[0]!.toUpperCase()}${name.slice(1)}` as "brightRed"] = ansi[at + 8];
  });
  return theme;
}

// Box-drawing characters join up only with a line height of 1 (htv's frame).
// A screen under 640 px wide, as a chat does, takes 12 px.
export function terminalOptions(root: HTMLElement = document.documentElement) {
  const isNarrow = typeof matchMedia === "function" && matchMedia(NARROW_SCREEN).matches;
  return {
    theme: terminalTheme(root),
    fontFamily: getComputedStyle(root).getPropertyValue("--mono").trim() || FALLBACK_MONO,
    fontSize: isNarrow ? 12 : 13,
    lineHeight: 1,
    // Off on purpose. xterm.js's DOM renderer lifts a low-contrast cell with a
    // style attribute, which desk's page refuses (style-src-attr; TMA's run in
    // docs/uat/runs.md). A refused lift also drops the cell's palette class, so
    // black text came out as the near-white default and greys looked like normal
    // text. Lifting needs style attributes allowed or another renderer.
    minimumContrastRatio: 1,
    cursorStyle: "block" as const,
    cursorBlink: true,
    scrollback: 5000,
  };
}

// Repaints the terminal the moment desk's theme changes: a chosen theme sets
// data-theme and its tokens on <html>, and System follows the OS.
export function followTheme(term: Pick<Terminal, "options">, root: HTMLElement = document.documentElement): () => void {
  const repaint = () => {
    term.options.theme = terminalTheme(root);
  };
  const watcher = new MutationObserver(repaint);
  watcher.observe(root, { attributes: true, attributeFilter: ["data-theme", "style"] });
  const system = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
  system?.addEventListener("change", repaint);
  return () => {
    watcher.disconnect();
    system?.removeEventListener("change", repaint);
  };
}
