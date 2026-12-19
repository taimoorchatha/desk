import { expect, test } from "bun:test";
import { join } from "node:path";

// A page module that loads xterm.js and the three approved addons, as the
// terminal package will. It is given to the bundler in memory, placed inside
// src/web so its imports resolve the way the real page's do.
const entry = join(import.meta.dir, "../../src/web/xterm-check.ts");
const source = `
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
export { Terminal, FitAddon, WebLinksAddon, Unicode11Addon };
`;

test("the page bundles xterm.js, its stylesheet and the approved addons", async () => {
  const built = await Bun.build({ entrypoints: [entry], files: { [entry]: source }, target: "browser", throw: false });
  expect(built.logs.filter((log) => log.level === "error")).toEqual([]);
  expect(built.success).toBe(true);
  const js = built.outputs.filter((output) => output.path.endsWith(".js"));
  const css = built.outputs.filter((output) => output.path.endsWith(".css"));
  expect(js).toHaveLength(1);
  expect(css).toHaveLength(1);
  const script = await js[0]!.text();
  expect(script).toContain("xterm-helper-textarea");
  expect(script).toMatch(/version\s*=\s*"11"/);
  expect(await css[0]!.text()).toContain(".xterm-viewport");
});

test("each xterm.js package is pinned to the exact approved version", async () => {
  const manifest = await Bun.file(join(import.meta.dir, "../../package.json")).json();
  expect(manifest.dependencies["@xterm/xterm"]).toBe("6.0.0");
  expect(manifest.dependencies["@xterm/addon-fit"]).toBe("0.11.0");
  expect(manifest.dependencies["@xterm/addon-web-links"]).toBe("0.12.0");
  expect(manifest.dependencies["@xterm/addon-unicode11"]).toBe("0.9.0");
  expect(manifest.dependencies["@xterm/addon-webgl"]).toBeUndefined();
  expect(manifest.dependencies["@xterm/addon-clipboard"]).toBeUndefined();
});
