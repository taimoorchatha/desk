// WCAG 2 contrast maths and a reader for the colour tokens in a stylesheet,
// shared by the tests that check desk's colours (and a theme's) against AA.
import { join } from "node:path";

export const WEB_DIR = join(import.meta.dir, "../../src/web");

function channel(hex: string, at: number): number {
  const value = parseInt(hex.slice(at, at + 2), 16) / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  return 0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);
}

export function contrast(a: string, b: string): number {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (lighter! + 0.05) / (darker! + 0.05);
}

// "--name: #rrggbb" lines of one block of CSS; a var() value is followed to the token it names.
export function hexTokens(block: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [, name, value] of block.matchAll(/--([\w-]+):\s*([^;]+);/g)) found[name!] = value!.trim();
  return found;
}

export function resolve(tokens: Record<string, string>, name: string): string {
  const value = tokens[name]!;
  const named = value.match(/^var\(--([\w-]+)\)$/);
  return named ? resolve(tokens, named[1]!) : value;
}

// The text colours and the surfaces they sit on. The accent also draws the
// focus ring, which needs only 3:1 as a non-text mark.
export const TEXT = ["text", "muted", "accent", "danger"];
export const SURFACES = ["bg", "surface", "sunken", "user-bg", "code-bg", "warn-bg"];

export function failures(tokens: Record<string, string>): string[] {
  const failed: string[] = [];
  const check = (fg: string, bg: string, minimum: number) => {
    const ratio = contrast(resolve(tokens, fg), resolve(tokens, bg));
    if (ratio < minimum) failed.push(`${fg} on ${bg} is ${ratio.toFixed(2)}:1, needs ${minimum}:1`);
  };
  for (const fg of TEXT) for (const bg of SURFACES) check(fg, bg, 4.5);
  for (const bg of SURFACES) check("ok", bg === "warn-bg" ? "code-bg" : bg, 4.5);
  for (const bg of SURFACES) check("focus", bg, 3);
  // The red banner draws its text, its links and its focus ring in --bg.
  check("bg", "danger", 4.5);
  return failed;
}
