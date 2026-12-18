import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leash } from "./cli/run.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-signal-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const mainPath = join(import.meta.dir, "../src/main.ts");

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

// Runs the real main.ts on the fake model, in a fake home, until it serves.
async function startMain(name: string, extraEnv: Record<string, string>) {
  const home = join(base, name);
  mkdirSync(join(home, "workspace"), { recursive: true });
  const port = freePort();
  const env = {
    PATH: process.env.PATH!,
    HOME: home,
    DESK_HOME: join(home, ".desk"),
    DESK_WORKSPACE: join(home, "workspace"),
    DESK_LLM: "fake",
    DESK_NO_OPEN: "1",
    DESK_PORT: String(port),
    ...extraEnv,
  };
  const desk = Bun.spawn(["bun", "--no-env-file", "--preload", leash, mainPath], { env, stdout: "ignore", stderr: "inherit" });
  const status = `http://127.0.0.1:${port}/api/status`;
  for (let tries = 0; tries < 200; tries++) {
    const answered = await fetch(status).then(() => true, () => false);
    if (answered) return { desk, status, port };
    await Bun.sleep(50);
  }
  desk.kill();
  throw new Error("desk did not start");
}

// Bun's hot reload answers its own /_bun/ paths before desk's guard sees them.
async function hotReloadSocket(port: number, origin: string): Promise<number> {
  const headers = { origin, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
  return (await fetch(`http://127.0.0.1:${port}/_bun/hmr`, { headers })).status;
}

test("the drain signal is ignored outside dev mode, and the page has no hot reload", async () => {
  const { desk, status, port } = await startMain("plain", {});
  expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).not.toContain("data-bun-dev-server-script");
  desk.kill("SIGUSR2");
  await Bun.sleep(300);
  expect(desk.exitCode).toBeNull();
  expect((await fetch(status)).status).toBe(401);
  desk.kill();
  await desk.exited;
}, 15_000);

test("in dev mode the page hot-reloads behind Host and Origin checks, and the drain signal exits cleanly", async () => {
  const { desk, port } = await startMain("dev", { DESK_DEV: "1" });
  const page = `http://127.0.0.1:${port}/`;
  expect(await (await fetch(page)).text()).toContain("data-bun-dev-server-script");
  expect((await fetch(page, { headers: { host: `evil.example:${port}` } })).status).toBe(403);
  expect(await hotReloadSocket(port, "http://evil.example")).toBe(403);
  expect(await hotReloadSocket(port, `http://127.0.0.1:${port}`)).toBe(101);
  desk.kill("SIGUSR2");
  expect(await desk.exited).toBe(0);
}, 15_000);
