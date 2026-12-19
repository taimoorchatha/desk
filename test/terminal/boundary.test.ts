// No tool, route, bus frame, peer or page package reaches a terminal
// (docs/spec/terminal.md, decision 5): only src/http/terminals.ts, which puts
// the guard and the switch in front of every way in, imports src/terminal/.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = join(import.meta.dir, "../..");
const ALLOWED = ["src/http/terminals.ts"];
// Static imports and re-exports, import(), side-effect imports and require().
const SPECIFIER = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"']+)["']/g;

function importsOfTerminal(source: string, file: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(SPECIFIER)) {
    const specifier = match[1]!;
    const target = relative(root, resolve(dirname(join(root, file)), specifier));
    const reachesTerminal = specifier.startsWith(".") && (target === "src/terminal" || target.startsWith("src/terminal/"));
    if (reachesTerminal) found.push(`${file} imports ${specifier}`);
  }
  return found;
}

test("only src/http/terminals.ts imports src/terminal/", () => {
  const files = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" });
  const found: string[] = [];
  for (const name of files.filter((file) => /\.(ts|tsx|js|jsx)$/.test(file))) {
    const file = join("src", name);
    const isInside = file.startsWith("src/terminal/");
    if (isInside || ALLOWED.includes(file)) continue;
    found.push(...importsOfTerminal(readFileSync(join(root, file), "utf8"), file));
  }
  expect(found).toEqual([]);
});

test("the scan sees every way to import, and not a page package's own terminal folder", () => {
  const source = [
    'import { x } from "../../terminal/sessions.ts";',
    'export * from "../../terminal";',
    'const y = await import ("../../terminal/pty.ts");',
    'import "../../terminal/screen.ts";',
    'require("../../terminal/env.ts");',
    'import { z } from "../../terminals-elsewhere.ts";',
    'import { w } from "./terminal/view.tsx";',
  ].join("\n");
  const found = importsOfTerminal(source, "src/web/packages/a.ts").map((line) => line.split(" imports ")[1]);
  expect(found).toEqual(["../../terminal/sessions.ts", "../../terminal", "../../terminal/pty.ts", "../../terminal/screen.ts", "../../terminal/env.ts"]);
});
