// Runs the real `desk` entry point (src/main.ts) in a child process, with a
// fake HOME and DESK_HOME in a temp folder and the fake model.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mainPath = join(import.meta.dir, "../../src/main.ts");
// Passed as `--preload`, so a desk a test leaves running ends with the test run.
export const leash = join(import.meta.dir, "../leash.ts");

// Short, because a unix socket path in DESK_HOME must fit in about 100 bytes.
export function tempHome(): { base: string; env: Record<string, string> } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "dk-")));
  mkdirSync(join(base, "h"));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: join(base, "h"),
    DESK_HOME: join(base, "d"),
    DESK_WORKSPACE: join(base, "ws"),
    DESK_LLM: "fake",
    DESK_NO_OPEN: "1",
  };
  return { base, env };
}

export function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

export function runDesk(args: string[], env: Record<string, string>) {
  const run = Bun.spawnSync([process.execPath, "--no-env-file", mainPath, ...args], { env });
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

// Starts desk serving and waits for the setup link it prints.
export async function startDesk(args: string[], env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, "--no-env-file", "--preload", leash, mainPath, ...args], { env, stdout: "pipe", stderr: "inherit" });
  let printed = "";
  const decoder = new TextDecoder();
  for await (const chunk of proc.stdout) {
    printed += decoder.decode(chunk);
    const link = printed.match(/open (http:\S+)/);
    if (link) return { proc, setupUrl: link[1]! };
  }
  throw new Error(`desk exited without a setup link: ${printed}`);
}

// Redeems a setup link the way a browser would, and returns what desk's page
// then sends with every request: the session cookie, and the page's token,
// which arrives in the redirect's fragment.
export async function signIn(setupUrl: string): Promise<Record<string, string>> {
  const res = await fetch(setupUrl, { redirect: "manual" });
  if (res.status !== 302) throw new Error(`setup link refused: ${res.status}`);
  const page = res.headers.get("location")!.split("#s=")[1]!;
  return { cookie: res.headers.get("set-cookie")!.split(";")[0]!, "x-desk-session": page };
}
