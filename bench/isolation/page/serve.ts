// The page bench: a bench desk with a heavy model, serving desk's page plus a
// bench-only script (bench.ts). Open the printed link in Chrome. The script
// lays the chats out side by side, sends the heavy messages, waits until each
// heavy chat has --warm steps of history, records frames, long tasks and input
// latency, and posts the numbers back here; this server writes them to
// bench/results/ and exits. None of it is in desk's own page or in the binaries.
//   bun bench/isolation/page/serve.ts [--heavy 6] [--warm 15] [--secs 8]
//     [--message "heavy steps=60 chunks=200 delay=10"] [--src <folder>] [--out <file>]
import type { Server } from "bun";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { buildDesk, type Script, stepsThisTurn, tempFolder } from "../desk.ts";

const PARAGRAPH = "The **quick** brown fox `jumps` over the lazy dog, and then [a link](https://example.com) follows with *emphasis* and more words to fill the line. ";

// About 1.5 KB of Markdown: a heading, paragraphs, a list and a code
// block, as in the measurement that isolation.md reports.
function block(step: number): string {
  const list = `- item one ${step}\n- item two with \`code\`\n- item three **bold**`;
  const code = `\`\`\`ts\nconst x = ${step};\nfunction double(a: number) { return a * 2; }\n\`\`\``;
  return [`## Step ${step} notes`, PARAGRAPH.repeat(5), list, code, PARAGRAPH.repeat(4)].join("\n\n");
}

// "heavy steps=S chunks=C delay=D": S steps that each stream a block in C
// deltas D ms apart and read a 20 KB file, then a last block.
export const heavyScript: Script = (req) => {
  const match = /heavy steps=(\d+) chunks=(\d+) delay=(\d+)/.exec(JSON.stringify(req.messages[0]));
  if (!match) return { text: block(0), chunks: 10, delayMs: 20 };
  const [steps, chunks, delayMs] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const step = stepsThisTurn(req);
  const turn = { text: block(step + 1), chunks, delayMs };
  if (step >= steps) return turn;
  return { ...turn, toolCalls: [{ name: "read_file", input: { path: "big.txt" } }] };
};

// Bun bundles the page from a file, so it is written beside the run, linking
// the chosen src's web code and this folder's script by relative paths.
function pageFile(src: string, folder: string): string {
  const link = (path: string) => relative(folder, realpathSync(path));
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>desk bench</title>
<link rel="stylesheet" href="${link(join(src, "web/styles.css"))}"></head>
<body data-bench="page"><div id="root"></div><script type="module" src="${link(join(src, "web/main.tsx"))}"></script>
<script type="module" src="${link(join(import.meta.dir, "bench.ts"))}"></script></body></html>`;
  writeFileSync(join(folder, "index.html"), html);
  return join(folder, "index.html");
}

export type PageOptions = { src?: string; heavy: number; message: string; warmSteps: number; secs: number; out: string };

export async function startPageBench(opts: PageOptions) {
  const src = opts.src ?? join(import.meta.dir, "../../../src");
  const folder = tempFolder("desk-bench-page-");
  const page = (await import(pageFile(src, folder))).default;
  let wrote: (path: string) => void = () => {};
  const done = new Promise<string>((resolve) => (wrote = resolve));
  const plan = { light: "", heavy: [] as string[], message: opts.message, warmSteps: opts.warmSteps, secs: opts.secs };
  const guarded = (handle: (req: Request) => Response | Promise<Response>) => (req: Request, server: Server<unknown>) =>
    desk.guard.check(req, server) ?? handle(req);
  async function saveResults(req: Request): Promise<Response> {
    mkdirSync(dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, JSON.stringify({ ...plan, src, page: await req.json() }, null, 2));
    wrote(opts.out);
    return new Response(null, { status: 204 });
  }
  // A heavy pane costs the page more as its history grows, so the page waits
  // until the shortest heavy thread has this many finished steps.
  function fewestSteps(): Response {
    const count = desk.db.query("SELECT count(*) AS n FROM events WHERE thread = ? AND type = 'msg.assistant'");
    const steps = plan.heavy.map((thread) => (count.get(thread) as { n: number }).n);
    return Response.json({ steps: Math.min(...steps) });
  }
  const routes = {
    "/": page,
    // desk's page keeps a sign-in link's token only once /api/status answers
    // 200 to it (src/web/session.ts). src/serve.ts, which holds desk's own
    // route, isn't run here; null leaves the page as with no status, as it was.
    "/api/status": guarded(() => Response.json(null)),
    "/bench/page/plan": guarded(() => Response.json(plan)),
    "/bench/page/steps": guarded(fewestSteps),
    "/bench/page/results": { POST: guarded(saveResults) },
  };
  const desk = await buildDesk({ src, script: heavyScript, routes });

  const workspace = tempFolder("desk-bench-page-ws-");
  writeFileSync(join(workspace, "big.txt"), "a line of a big file\n".repeat(1000));
  const newThread = async (title: string) => {
    const body = JSON.stringify({ title, workspace });
    const res = await fetch(`http://${desk.host}/api/threads`, { method: "POST", headers: { ...desk.headers, "content-type": "application/json" }, body });
    return ((await res.json()) as { id: string }).id;
  };
  plan.light = await newThread("light");
  for (let i = 0; i < opts.heavy; i++) plan.heavy.push(await newThread(`heavy ${i + 1}`));
  const link = `http://${desk.host}/setup?code=${desk.guard.newSetupCode()}`;
  async function stop() {
    await desk.stop();
    for (const temp of [folder, workspace]) rmSync(temp, { recursive: true, force: true });
  }
  return { desk, link, done, stop };
}

if (import.meta.main) {
  const text = { type: "string" } as const;
  const { values } = parseArgs({ options: { heavy: text, warm: text, message: text, secs: text, src: text, out: text } });
  const date = new Date().toISOString().slice(0, 10);
  const out = values.out ?? join(import.meta.dir, "../../results", `isolation-page-${date}.json`);
  const message = values.message ?? "heavy steps=60 chunks=200 delay=10";
  const options = { src: values.src, heavy: Number(values.heavy ?? 6), message, warmSteps: Number(values.warm ?? 15), secs: Number(values.secs ?? 8), out };
  const bench = await startPageBench(options);
  console.log(`open in Chrome: ${bench.link}`);
  console.log(`wrote ${await bench.done}`);
  await bench.stop();
  process.exit(0);
}
