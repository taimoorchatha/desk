// The tool microbench (editing.md, "tools"): no model. Each case's median and
// p90 over N runs, and the longest event-loop stall while it ran, from HA's
// probe. search and list_files walk the desk repo itself.
//   bun bench/tools.ts [--runs 30] [--src <folder>] [--out <file>]
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { tempFolder } from "./isolation/desk.ts";
import { percentile, startProbe } from "./isolation/probe.ts";

const repo = join(import.meta.dir, "..");

export async function benchTools(opts: { runs?: number; src?: string } = {}) {
  const src = opts.src ?? join(repo, "src");
  const { builtinTools, runTool } = (await import(join(src, "tools/registry.ts"))) as typeof import("../src/tools/registry.ts");
  const sandbox = (await import(join(src, "sandbox/index.ts"))) as typeof import("../src/sandbox/index.ts");
  const workspace = tempFolder("desk-tools-");
  const threadTmp = sandbox.threadTempDir(`bench-tools-${process.pid}`);
  writeFileSync(join(workspace, "read.ts"), Array.from({ length: 300 }, (_, i) => `export const line${i} = ${i};\n`).join(""));
  writeFileSync(join(workspace, "edit.ts"), Array.from({ length: 200 }, (_, i) => `export const line${i} = "A";\n`).join(""));
  const ctx = (folder: string) => ({ workspace: folder, thread: "bench", signal: new AbortController().signal, seen: new Map() });
  const tool = (folder: string, name: string, input: unknown) => {
    const context = ctx(folder);
    return () => runTool(builtinTools, { name, input }, context);
  };
  // One context for every edit, so the read it starts with counts as seen.
  const editing = ctx(workspace);
  await runTool(builtinTools, { name: "read_file", input: { path: "edit.ts" } }, editing);
  let edits = 0;
  const flip = () => (edits++ % 2 === 0 ? ['line100 = "A"', 'line100 = "B"'] : ['line100 = "B"', 'line100 = "A"']);
  const spawnTrue = () => {
    const child = sandbox.sandboxedSpawn(["/usr/bin/true"], sandbox.defaultPolicy(workspace, threadTmp, false), { cwd: workspace, env: {} });
    return new Promise((resolve) => child.once("exit", resolve));
  };
  const cases: [string, () => Promise<unknown>][] = [
    ["read_file 300 lines", tool(workspace, "read_file", { path: "read.ts" })],
    ["edit_file 200 lines", () => {
      const [old_text, new_text] = flip();
      return runTool(builtinTools, { name: "edit_file", input: { path: "edit.ts", old_text, new_text } }, editing);
    }],
    ["search desk repo", tool(repo, "search", { pattern: "appendEvent" })],
    ["list_files **/*.ts", tool(repo, "list_files", { pattern: "**/*.ts" })],
    ["run_command echo hi", tool(workspace, "run_command", { command: "echo hi" })],
    ["bare sandboxed spawn", spawnTrue],
  ];

  const probe = startProbe(2);
  const results: Record<string, { p50: number; p90: number; stallMs: number }> = {};
  try {
    for (const [name, run] of cases) {
      const times: number[] = [];
      probe.reset();
      for (let i = 0; i < (opts.runs ?? 30); i++) {
        const started = performance.now();
        const result = (await run()) as { status?: string; output?: string };
        if (result?.status === "error") throw new Error(`${name}: ${result.output}`);
        times.push(performance.now() - started);
      }
      times.sort((a, b) => a - b);
      results[name] = { p50: percentile(times, 50), p90: percentile(times, 90), stallMs: probe.summary().max };
    }
  } finally {
    probe.stop();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(threadTmp, { recursive: true, force: true });
  }
  return results;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { runs: { type: "string" }, src: { type: "string" }, out: { type: "string" } } });
  // The commit of the desk being measured, which differs from the harness's own when --src is given.
  const measuredCommit = Bun.spawnSync(["git", "-C", values.src ?? repo, "rev-parse", "--short", "HEAD"]).stdout.toString().trim();
  if (!measuredCommit) throw new Error("--src must be in a git checkout, so the result can name the commit it measured");
  // Set before src's config.ts loads, so the sandbox hides this run's home, not ~/.desk.
  const home = tempFolder("desk-tools-home-");
  process.env.DESK_HOME = home;
  const results = await benchTools({ runs: Number(values.runs ?? 30), src: values.src });
  rmSync(home, { recursive: true, force: true });
  for (const [name, r] of Object.entries(results)) console.log(`${name.padEnd(22)} p50 ${r.p50.toFixed(1)} ms  p90 ${r.p90.toFixed(1)} ms  stall ${r.stallMs.toFixed(0)} ms`);
  const commit = Bun.spawnSync(["git", "-C", repo, "rev-parse", "--short", "HEAD"]).stdout.toString().trim();
  const out = values.out ?? join(repo, "bench/results", `tools-${new Date().toISOString().slice(0, 10)}-${measuredCommit}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify({ commit, measuredCommit, src: values.src, results }, null, 2));
  console.log(`wrote ${out}`);
}
