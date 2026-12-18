import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPortFree, openTunnel, type Tunnel } from "../../src/machines/tunnel.ts";
import { freePort } from "../cli/run.ts";
import { makeFakeBox } from "./fake-box.ts";

const leash = join(import.meta.dir, "../leash.ts");

const savedHome = process.env.HOME;
let home: string;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-tunnel-home-")));
  home = join(process.env.HOME, ".desk");
});
afterAll(() => {
  process.env.HOME = savedHome;
});

let fake: ReturnType<typeof makeFakeBox>;
let tunnel: Tunnel | undefined;
let port: number;
beforeEach(() => {
  fake = makeFakeBox();
  port = freePort();
  mkdirSync(join(home, "machines"), { recursive: true });
  writeFileSync(join(home, "machines", "known_hosts"), "desk-m-0123456789ab ssh-ed25519 AAAAkey1\n");
});
afterEach(async () => {
  await tunnel?.stop();
  tunnel = undefined;
});

const open = (more: { answerWaitMs?: number } = {}) =>
  openTunnel({ id: "m-0123456789ab", dest: "alice@box", port }, { home, ssh: fake.path, retryMs: 20, ...more });

const tunnelRuns = () => fake.runs().filter((argv) => argv.includes("-L"));

async function until(isTrue: () => boolean | Promise<boolean>) {
  for (let tries = 0; tries < 500; tries++) {
    if (await isTrue()) return;
    await Bun.sleep(20);
  }
  throw new Error("waited 10 s for nothing");
}

test("the tunnel is one pinned ssh with one forward, up once a request through it answers", async () => {
  tunnel = open();
  expect(await tunnel.firstTry).toBe(true);
  expect(tunnel.state()).toBe("up");

  // Before it, only the config check ran.
  expect(fake.runs()[0]).toEqual(["-G", "--", "alice@box"]);
  const argv = tunnelRuns()[0]!;
  const forward = `127.0.0.1:${port}:127.0.0.1:${port}`;
  expect(argv.slice(-5)).toEqual(["-L", forward, "--", "alice@box", "cat"]);
  const fixed = [
    "ExitOnForwardFailure=yes", "GatewayPorts=no", "ServerAliveInterval=15", "ServerAliveCountMax=3", "BatchMode=yes",
    "StrictHostKeyChecking=yes", `UserKnownHostsFile=${home}/machines/known_hosts`, "HostKeyAlias=desk-m-0123456789ab",
    "ControlMaster=no", "ControlPath=none", "ForwardAgent=no",
  ];
  for (const option of fixed) expect(argv[argv.indexOf(option) - 1]).toBe("-o");
  // -n would close the pipe that ends the tunnel when desk exits.
  expect(argv).not.toContain("-n");
  expect(argv.filter((arg) => arg === "-L")).toHaveLength(1);

  await tunnel.stop();
  expect(tunnel.state()).toBe("stopped");
  await until(() => isPortFree(port));
  expect(tunnelRuns()).toHaveLength(1);
});

test("the config is checked before every ssh, so a forward it gained since the add never rides on the tunnel", async () => {
  fake.answer({ config: "localforward 0.0.0.0:4395 [127.0.0.1]:4392" });
  tunnel = open();
  expect(await tunnel.firstTry).toBe(false);
  expect(tunnel.state()).toBe("offline");
  expect(tunnel.why()).toBe("your ~/.ssh/config gives alice@box localforward; desk won't use a destination that does");
  await until(() => fake.runs().length >= 3);
  expect(tunnelRuns()).toEqual([]);

  // The owner takes the forward out, and the next try opens the tunnel.
  fake.answer({});
  await until(() => tunnel!.state() === "up");
  expect(tunnel.why()).toBeNull();
});

test("a changed host key stops the tunnel, and it never tries again", async () => {
  fake.answer({ exitCode: 255, log: "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\n", key: "AAAAkey2" });
  tunnel = open();
  expect(await tunnel.firstTry).toBe(false);
  await until(() => tunnel!.state() === "host-key-changed");
  await Bun.sleep(300);
  expect(tunnelRuns()).toHaveLength(1);
});

test("the box's own words about a changed key, with the pinned key still offered, are only a failed try", async () => {
  fake.answer({ exitCode: 255, log: "Their offer: Host key verification failed\n" });
  tunnel = open();
  expect(await tunnel.firstTry).toBe(false);
  await until(() => tunnelRuns().length >= 3);
  expect(tunnel.state()).toBe("offline");
});

test("a port taken on this laptop starts no ssh, and is never tried again", async () => {
  const other = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("someone else's") });
  try {
    tunnel = open();
    expect(await tunnel.firstTry).toBe(false);
    await until(() => tunnel!.state() === "port-taken");
    await Bun.sleep(300);
    expect(fake.runs()).toEqual([]);
  } finally {
    other.stop(true);
  }
});

test("an ssh that fails is tried again, until the tunnel answers", async () => {
  fake.answer({ exitCode: 255, log: "ssh: connect to host box port 22: Connection refused\n" });
  tunnel = open();
  expect(await tunnel.firstTry).toBe(false);
  await until(() => tunnelRuns().length >= 3);
  expect(tunnel.state()).toBe("offline");

  fake.answer({});
  await until(() => tunnel!.state() === "up");
});

test("a stranger that answers on the port is not the tunnel: up needs an echo through desk's own ssh", async () => {
  fake.answer({ silent: true, noEcho: true });
  tunnel = open({ answerWaitMs: 500 });
  await until(() => tunnelRuns().length >= 1);
  const stranger = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("Unauthorized", { status: 401 }) });
  try {
    expect(await tunnel.firstTry).toBe(false);
    expect(tunnel.state()).not.toBe("up");
  } finally {
    stranger.stop(true);
  }
});

test("an ssh that connects but carries no answer is ended and tried again", async () => {
  fake.answer({ silent: true });
  tunnel = open({ answerWaitMs: 300 });
  expect(await tunnel.firstTry).toBe(false);
  expect(tunnel.state()).not.toBe("up");
  await until(() => tunnelRuns().length >= 2);
});

// Another process that holds this test's tunnel, as a desk does; resolves once the tunnel is up.
async function startDesk() {
  const harness = join(home, "..", "harness.ts");
  const tunnelPath = join(import.meta.dir, "../../src/machines/tunnel.ts");
  const start = `openTunnel({ id: "m-0123456789ab", dest: "alice@box", port: ${port} }, { home: ${JSON.stringify(home)}, ssh: ${JSON.stringify(fake.path)} })`;
  writeFileSync(harness, `import ${JSON.stringify(leash)};\nimport { openTunnel } from ${JSON.stringify(tunnelPath)};\nawait ${start}.firstTry;\nconsole.log("up");\nsetInterval(() => {}, 1000);\n`);
  const desk = Bun.spawn([process.execPath, "--no-env-file", harness], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, NODE_ENV: "test" }, stdout: "pipe" });
  for await (const chunk of desk.stdout) {
    if (new TextDecoder().decode(chunk).includes("up")) break;
  }
  return desk;
}

test("when desk is killed with nothing open through the tunnel, the pipe closes and the tunnel ends with it", async () => {
  const desk = await startDesk();
  expect(await isPortFree(port)).toBe(false);

  desk.kill("SIGKILL");
  await desk.exited;
  await until(() => isPortFree(port));
}, 20_000);

test("a killed desk's tunnel that a connection holds open is waited for, not given up on", async () => {
  const desk = await startDesk();
  const held = await fetch(`http://127.0.0.1:${port}/hold`);
  expect(held.status).toBe(200);
  // The tab reads its socket until the test closes it. A response that nothing
  // reads or refers to is garbage, and collecting it closes the socket, which
  // would end the hold whenever the collector happens to run.
  const tab = held.body!.getReader();
  desk.kill("SIGKILL");
  await desk.exited;

  // The old ssh keeps the port for as long as the tab is open.
  tunnel = open();
  expect(await tunnel.firstTry).toBe(false);
  expect(tunnel.state()).toBe("port-taken");
  expect(tunnel.why()).toBe(`port ${port} is still held by the tunnel of a desk that was killed; it frees when what is open through it closes`);
  // Time for a few retries, 20 ms apart and doubling: none may start an ssh while the tab is open.
  await Bun.sleep(300);
  expect(tunnel.state()).toBe("port-taken");
  expect(tunnelRuns()).toHaveLength(1);

  await tab.cancel();
  await until(() => tunnel!.state() === "up");
  expect(tunnel.why()).toBeNull();
  expect(tunnelRuns()).toHaveLength(2);
}, 20_000);
