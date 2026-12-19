// Builds desk as one standalone binary per release target, all from this
// machine (Bun cross-compiles), and writes SHASUMS256.txt beside them.
// The web UI rides along through main.ts's HTML import.
// Run: bun scripts/build.ts [target ...]   (no targets builds all four)
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const allTargets = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"];

const root = join(import.meta.dir, "..");

export function binaryName(version: string, target: string): string {
  return `desk-${version}-${target}`;
}

function readVersion(): string {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (typeof pkg.version !== "string") throw new Error("package.json has no version");
  return pkg.version;
}

export function compileArgs(target: string, outfile: string): string[] {
  return [
    process.execPath, "build", "--compile",
    // Bytecode roughly halves start-up (measured 236-251 ms down to 124-142 ms)
    // for about 3 MB more binary. Bytecode defaults to CommonJS, which rejects
    // main.ts's top-level await, so the format must be ESM.
    "--bytecode", "--format=esm",
    // Without this the web UI ships unminified with React's development build
    // (1,568,293 bytes of JS; 472,537 with it), because the compiled page's bundle
    // doesn't pick up the production setting on its own. It sets NODE_ENV=production
    // and minifies. `bun run dev` doesn't build, so it keeps the development build.
    "--production",
    // A user's .env or bunfig.toml must not change how the shipped binary behaves.
    "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
    `--target=bun-${target}`, `--outfile=${outfile}`, join(root, "src/main.ts"),
    // Bun bundles a Worker only when it is an entry point; without this the
    // binary can't start the import's Worker (src/import/job.ts).
    join(root, "src/import/worker.ts"),
  ];
}

function compile(target: string, outfile: string) {
  const proc = Bun.spawnSync(compileArgs(target, outfile), { stdio: ["ignore", "inherit", "inherit"] });
  if (proc.exitCode !== 0) throw new Error(`building ${target} failed`);
}

// Returns the names written to outDir, SHASUMS256.txt last.
export function build(targets: string[], outDir: string): string[] {
  const version = readVersion();
  mkdirSync(outDir, { recursive: true });

  const names: string[] = [];
  const sumLines: string[] = [];
  for (const target of targets) {
    const name = binaryName(version, target);
    const outfile = join(outDir, name);
    compile(target, outfile);
    names.push(name);
    const hash = createHash("sha256").update(readFileSync(outfile)).digest("hex");
    // Two spaces: the format `shasum -a 256 -c` and `sha256sum -c` read.
    sumLines.push(`${hash}  ${name}`);
  }
  writeFileSync(join(outDir, "SHASUMS256.txt"), sumLines.join("\n") + "\n");
  return [...names, "SHASUMS256.txt"];
}

if (import.meta.main) {
  const asked = process.argv.slice(2);
  const unknown = asked.filter((target) => !allTargets.includes(target));
  if (unknown.length > 0) {
    console.error(`unknown target: ${unknown.join(", ")} (known: ${allTargets.join(", ")})`);
    process.exit(1);
  }
  const targets = asked.length > 0 ? asked : allTargets;
  const written = build(targets, join(root, "dist"));
  console.log(`built into dist/: ${written.join(", ")}`);
}
