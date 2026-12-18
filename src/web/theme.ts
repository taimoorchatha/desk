// The theme applier. The owner's choice (System, Light, Dark or a theme a
// package contributes to the `theme` slot) is kept in localStorage and shown
// by setting data-theme and, for a contributed theme, its CSS variables on
// <html>. styles.css holds the light and dark tokens, so with no choice the
// page follows the system and needs nothing from here.
import { useEffect, useSyncExternalStore } from "react";
import { contributionsOf, type Theme } from "./slots.tsx";

const KEY = "desk.theme";
export const BUILT_IN_THEMES = [
  { id: "system", title: "System" },
  { id: "light", title: "Light" },
  { id: "dark", title: "Dark" },
];

const listeners = new Set<() => void>();

export function chosenTheme(): string {
  // Tests run without a browser, where there is no localStorage.
  if (typeof localStorage === "undefined") return "system";
  return localStorage.getItem(KEY) ?? "system";
}

export function chooseTheme(id: string): void {
  localStorage.setItem(KEY, id);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// A package's data crosses a boundary: a theme without an id, a title or a
// token map is ignored, and only custom properties can be set, so a theme
// can't restyle with anything but the tokens.
export function contributedThemes(): Theme[] {
  const found = contributionsOf("theme") as unknown as Partial<Theme>[];
  return found.filter((theme): theme is Theme => typeof theme.id === "string" && typeof theme.title === "string" && typeof theme.tokens === "object" && theme.tokens !== null);
}

// The colour pairs the guard-rail UI draws: the red YOLO badge and "loosened" marks (--bg on --danger),
// the warning banners (--text and --accent on --warn-bg), and danger-coloured text on the page.
const GUARD_RAIL_PAIRS = [["bg", "danger"], ["text", "warn-bg"], ["accent", "warn-bg"], ["danger", "bg"], ["danger", "surface"]];

// Only hex and rgb(r, g, b), which is all a theme needs; anything else is not trusted to be a colour.
function parseColour(value: string): number[] | null {
  const hex = value.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const digits = hex[1]!.length === 3 ? hex[1]!.replace(/./g, "$&$&") : hex[1]!;
    return [0, 2, 4].map((at) => parseInt(digits.slice(at, at + 2), 16));
  }
  const rgb = value.trim().match(/^rgb\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})\s*\)$/);
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null;
}

function luminance(rgb: number[]): number {
  const [red, green, blue] = rgb.map((byte) => {
    const value = byte / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
}

// Principle 6: a loosened guard rail is never out of sight. A theme that paints the YOLO badge
// or a warning banner in its own background would hide one, so it must keep these pairs at AA.
function guardRailsReadable(root: HTMLElement): boolean {
  const style = getComputedStyle(root);
  for (const [foreground, background] of GUARD_RAIL_PAIRS) {
    const front = parseColour(style.getPropertyValue(`--${foreground}`));
    const back = parseColour(style.getPropertyValue(`--${background}`));
    if (!front || !back) return false;
    const [lighter, darker] = [luminance(front), luminance(back)].sort((a, b) => b - a);
    if ((lighter! + 0.05) / (darker! + 0.05) < 4.5) return false;
  }
  return true;
}

// Variables the last contributed theme set, so the next choice can take them off.
let setByTheme: string[] = [];

export function applyTheme(root: HTMLElement, choice: string, themes: Theme[], prefersDark: boolean): void {
  for (const name of setByTheme) root.style.removeProperty(name);
  setByTheme = [];
  const contributed = themes.find((theme) => theme.id === choice);
  const scheme = choice === "light" || choice === "dark" ? choice : prefersDark ? "dark" : "light";
  // A choice that matches nothing, such as a theme whose package is now off, is System.
  const isSystem = !contributed && choice !== "light" && choice !== "dark";
  if (isSystem) return root.removeAttribute("data-theme");
  root.setAttribute("data-theme", scheme);
  for (const [name, value] of Object.entries(contributed?.tokens[scheme] ?? {})) {
    if (!/^--[a-z][\w-]*$/.test(name) || typeof value !== "string") continue;
    root.style.setProperty(name, value);
    setByTheme.push(name);
  }
  if (contributed && !guardRailsReadable(root)) {
    console.warn(`theme "${contributed.id}" would make a guard-rail warning unreadable, so desk is using System`);
    applyTheme(root, "system", [], prefersDark);
  }
}

export function useChosenTheme(): string {
  return useSyncExternalStore(subscribe, chosenTheme, () => "system");
}

export function useThemeApplier(): void {
  const choice = useChosenTheme();
  useEffect(() => {
    const dark = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    const apply = () => applyTheme(document.documentElement, choice, contributedThemes(), dark?.matches ?? false);
    apply();
    dark?.addEventListener("change", apply);
    return () => dark?.removeEventListener("change", apply);
  }, [choice]);
}
