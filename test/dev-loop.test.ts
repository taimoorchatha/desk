import { afterAll, afterEach, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// dev.ts runs for real, watching a fake src folder whose entry stands in for
// main.ts: it logs each start and each drain, and serves "ok" on the port.
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-devloop-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const devPath = join(import.meta.dir, "../src/dev.ts");
// Each fixture desk and the harness import this, so none outlives the test run.
const LEASH = `import ${JSON.stringify(join(import.meta.dir, "leash.ts"))};`;

const GOOD_ENTRY = `
${LEASH}
import { appendFileSync } from "node:fs";
appendFileSync(process.env.DESK_TEST_LOG!, "start\\n");
process.on("SIGUSR2", () => { appendFileSync(process.env.DESK_TEST_LOG!, "drain\\n"); process.exit(0); });
Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.DESK_PORT), fetch: () => new Response("ok") });
`;
const BROKEN_ENTRY = `${LEASH}\nthrow new Error("a broken edit");\n`;
// Binds the port, then never answers, and ignores SIGTERM as a hung desk would;
// its busy loop starves every timer, so only the leash's worker can end it.
const HUNG_ENTRY = `
${LEASH}
import { appendFileSync } from "node:fs";
appendFileSync(process.env.DESK_TEST_LOG!, "hung\\n");
process.on("SIGTERM", () => process.exit(0));
Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.DESK_PORT), fetch: () => new Response("never") });
setTimeout(() => { while (true) {} }, 0);
`;
// Serves long enough to pass the start-up check, then crashes.
const CRASH_ENTRY = `
${LEASH}
import { appendFileSync } from "node:fs";
appendFileSync(process.env.DESK_TEST_LOG!, "crashing\\n");
Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.DESK_PORT), fetch: () => new Response("ok") });
setTimeout(() => { throw new Error("a late crash"); }, 1000);
`;

let dev: Subprocess | undefined;
// SIGKILL, because dev.ts may be stopped by a hung desk that ignores SIGTERM; its
// fixture desk then ends within a second, by the leash.
afterEach(async () => {
  dev?.kill("SIGKILL");
  await dev?.exited;
});

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

function startDev(name: string) {
  const root = join(base, name);
  const src = join(root, "src");
  mkdirSync(join(src, "web"), { recursive: true });
  mkdirSync(join(root, "home"));
  writeFileSync(join(root, "home", ".env"), "");
  writeFileSync(join(src, "main.ts"), GOOD_ENTRY);
  const harness = join(root, "harness.ts");
  writeFileSync(harness, `${LEASH}\nimport { runDev } from ${JSON.stringify(devPath)};\nrunDev(process.argv[2], process.argv[3]);\n`);
  const log = join(root, "log");
  writeFileSync(log, "");
  const port = freePort();
  // DESK_TEST_LOG, because dev.ts passes desk only DESK_* and a few other names.
  const env = { PATH: process.env.PATH!, HOME: join(root, "home"), DESK_HOME: join(root, "data"), DESK_PORT: String(port), DESK_TEST_LOG: log, DESK_DEV_NO_OPEN: "1" };
  dev = Bun.spawn(["bun", "--no-env-file", harness, src, join(src, "main.ts")], { env, stdout: "ignore", stderr: "ignore" });
  const lines = () => readFileSync(log, "utf8").split("\n").filter((line) => line !== "");
  return { src, port, lines };
}

async function until(condition: () => boolean | Promise<boolean>, seconds = 15) {
  for (let tries = 0; tries < seconds * 20; tries++) {
    if (await condition()) return;
    await Bun.sleep(50);
  }
  throw new Error("timed out");
}

test("a save under web/ doesn't restart desk; three saves within a second restart it once, after a drain", async () => {
  const { src, lines } = startDev("settle");
  await until(() => lines().length === 1);

  writeFileSync(join(src, "web", "app.tsx"), "// edited\n");
  await Bun.sleep(1500);
  expect(lines()).toEqual(["start"]);

  for (const name of ["a.ts", "b.ts", "a.ts"]) {
    writeFileSync(join(src, name), `// ${Math.random()}\n`);
    await Bun.sleep(300);
  }
  await until(() => lines().length === 3);
  await Bun.sleep(1500);
  expect(lines()).toEqual(["start", "drain", "start"]);
}, 20_000);

test("a broken edit leaves dev.ts watching, tells the browser, and the next good save recovers", async () => {
  const { src, port, lines } = startDev("broken");
  await until(() => lines().length === 1);

  writeFileSync(join(src, "main.ts"), BROKEN_ENTRY);
  const page = `http://127.0.0.1:${port}/`;
  const failedPage = async () => (await fetch(page).catch(() => null))?.status === 503;
  await until(failedPage);
  expect(await (await fetch(page)).text()).toContain("desk failed to start after a code change; fix it and save");

  const origin = `http://127.0.0.1:${port}`;
  const api = await fetch(`${page}api/threads/x/messages`, { method: "POST", body: "{}", headers: { Origin: origin } });
  expect(api.status).toBe(503);
  expect(await api.json()).toEqual({ error: "desk failed to start after a code change; fix it and save." });

  // As in desk's guard, a request that changes something must prove its origin.
  expect((await fetch(`${page}api/threads/x/messages`, { method: "POST", body: "{}" })).status).toBe(403);
  expect((await fetch(`${page}api/threads/x/messages`, { method: "POST", body: "{}", headers: { Origin: "http://evil.example" } })).status).toBe(403);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers: { Origin: origin } } as any);
  const frame = await new Promise((resolve) => (socket.onmessage = (message) => resolve(JSON.parse(String(message.data)))));
  expect(frame).toEqual({ type: "dev.failed" });
  const foreign = await fetch(page, { headers: { Host: `evil.example:${port}` } });
  expect(foreign.status).toBe(421);
  // Another user can serve localhost on [::1], so not even this page answers to it.
  const atLocalhost = await fetch(page, { headers: { Host: `localhost:${port}` } });
  expect(atLocalhost.status).toBe(421);
  const fromLocalhost = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers: { Origin: `http://localhost:${port}` } } as any);
  const refused = await new Promise((resolve) => ((fromLocalhost.onopen = () => resolve("opened")), (fromLocalhost.onerror = () => resolve("refused"))));
  expect(refused).toBe("refused");

  writeFileSync(join(src, "main.ts"), GOOD_ENTRY);
  await until(async () => (await fetch(page).catch(() => null))?.status === 200);
  expect(await (await fetch(page)).text()).toBe("ok");
  expect(lines()).toEqual(["start", "drain", "start"]);
}, 20_000);

async function status(port: number): Promise<number | undefined> {
  return (await fetch(`http://127.0.0.1:${port}/`).catch(() => null))?.status;
}

test("a desk that binds the port but never answers is killed, reported, and the next good save recovers", async () => {
  const { src, port, lines } = startDev("hung");
  await until(() => lines().length === 1);

  writeFileSync(join(src, "main.ts"), HUNG_ENTRY);
  await until(async () => (await status(port)) === 503, 30);
  writeFileSync(join(src, "main.ts"), GOOD_ENTRY);
  await until(async () => (await status(port)) === 200);
  expect(lines()).toEqual(["start", "drain", "hung", "start"]);
}, 50_000);

test("a desk that serves and then crashes on its own is reported, and the next good save recovers", async () => {
  const { src, port, lines } = startDev("crash");
  await until(() => lines().length === 1);

  writeFileSync(join(src, "main.ts"), CRASH_ENTRY);
  await until(() => lines().length === 3);
  await until(async () => (await status(port)) === 503);
  writeFileSync(join(src, "main.ts"), GOOD_ENTRY);
  await until(async () => (await status(port)) === 200);
  expect(lines()).toEqual(["start", "drain", "crashing", "start"]);
}, 40_000);
