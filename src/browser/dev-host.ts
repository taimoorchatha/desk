// How `bun run dev` runs the browser's host (docs/spec/browser.md, "How the
// host starts"): the checkout usually isn't readable inside the sandbox, so
// desk bundles host.ts into the browsers folder, which browser policies can
// read and no sandboxed process can write.
import type { BunPlugin } from "bun";
import { readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { browsersFolder } from "../sandbox/index.ts";

// playwright-core reads its package.json and browsers.json at run time from
// the folder it was bundled from, the checkout, so inside the sandbox the host
// died at its import (GR-B8). These two reads become the files' contents.
const PLAYWRIGHT_JSON = /require\(\w+\.default\.join\(packageRoot, "(package\.json|browsers\.json)"\)\)/g;
const EXPECTED_READS = 2;

export async function bundleHost(outdir = join(browsersFolder(), "dev-host")): Promise<string> {
  let embedded = 0;
  const embedJson: BunPlugin = {
    name: "embed-playwright-json",
    setup(build) {
      build.onLoad({ filter: /playwright-core[\\/]lib[\\/].*\.js$/ }, async ({ path }) => {
        const packageRoot = path.slice(0, path.lastIndexOf(`${sep}lib${sep}`));
        const source = await Bun.file(path).text();
        const contents = source.replace(PLAYWRIGHT_JSON, (_, name: string) => {
          embedded++;
          return `(${readFileSync(join(packageRoot, name), "utf8")})`;
        });
        return { contents, loader: "js" };
      });
    },
  };
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "host.ts")], outdir, target: "bun", plugins: [embedJson] });
  if (!built.success) throw new Error(`desk couldn't bundle the browser's host: ${built.logs.join("; ")}`);
  // Without both, the bundle would still build and then fail inside the sandbox.
  if (embedded !== EXPECTED_READS) throw new Error("playwright-core no longer reads package.json and browsers.json the way src/browser/dev-host.ts expects");
  return built.outputs[0]!.path;
}

// The installed binary runs itself; `bun run dev` runs a bundle, made once per run.
let devBundle: Promise<string> | undefined;
export async function defaultHostArgv(): Promise<string[]> {
  const isCompiled = import.meta.dir.startsWith("/$bunfs/");
  if (isCompiled) return [process.execPath, "browser-host"];
  devBundle ??= bundleHost().catch((err) => {
    devBundle = undefined;
    throw err;
  });
  return [process.execPath, "--no-env-file", await devBundle];
}
