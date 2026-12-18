// bun run dev opens one signed-in tab, once. No test opens a real browser: the
// opener is a stand-in that appends to a log.
import { afterAll, afterEach, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSignedInTab } from "../src/dev.ts";
import { linkSocketPath, serveLinkSocket } from "../src/http/link.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-devopen-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const devPath = join(import.meta.dir, "../src/dev.ts");
// The harness and the desk it starts import this, so neither outlives the test run.
const LEASH = `import ${JSON.stringify(join(import.meta.dir, "leash.ts"))};`;

const ENTRY = `
${LEASH}
import { appendFileSync } from "node:fs";
appendFileSync(process.env.DESK_TEST_LOG!, "start\\n");
process.on("SIGUSR2", () => process.exit(0));
Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.DESK_PORT), fetch: () => new Response("ok") });
`;
// A harness whose opener only logs, so the owner's browser stays shut.
const HARNESS = (devImport: string) => `
${LEASH}
import { appendFileSync } from "node:fs";
import { runDev } from ${JSON.stringify(devImport)};
runDev(process.argv[2], process.argv[3], async (home) => appendFileSync(process.env.DESK_TEST_LOG!, "open " + home + "\\n"));
`;

let dev: Subprocess | undefined;
afterEach(async () => {
  dev?.kill("SIGKILL");
  await dev?.exited;
});

async function until(condition: () => boolean) {
  for (let tries = 0; tries < 300 && !condition(); tries++) await Bun.sleep(50);
  if (!condition()) throw new Error("timed out");
}

test("the first start opens a tab on the dev desk's home, and a restart opens none", async () => {
  const src = join(base, "src");
  mkdirSync(src);
  writeFileSync(join(src, "main.ts"), ENTRY);
  const harness = join(base, "harness.ts");
  writeFileSync(harness, HARNESS(devPath));
  const log = join(base, "log");
  writeFileSync(log, "");
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  const home = join(base, "data");
  const env = { PATH: process.env.PATH!, HOME: base, DESK_HOME: home, DESK_PORT: String(port), DESK_TEST_LOG: log };
  dev = Bun.spawn(["bun", "--no-env-file", harness, src, join(src, "main.ts")], { env, stdout: "ignore", stderr: "ignore" });
  const lines = () => readFileSync(log, "utf8").split("\n").filter((line) => line !== "");

  await until(() => lines().includes(`open ${home}`));
  writeFileSync(join(src, "changed.ts"), "// edited\n");
  await until(() => lines().filter((line) => line === "start").length === 2);
  await Bun.sleep(500);
  expect(lines().filter((line) => line.startsWith("open "))).toEqual([`open ${home}`]);
}, 20_000);

// A running desk whose start-up test of the sign-in peer check passed or failed.
async function withDesk(peerCheckOn: boolean, run: (home: string) => Promise<void>) {
  const home = mkdtempSync(join(base, "h-"));
  const socket = serveLinkSocket(linkSocketPath(home), () => "link", undefined, undefined, async () => peerCheckOn);
  try {
    await run(home);
  } finally {
    socket.stop(true);
  }
}

test("DESK_DEV_NO_OPEN=1 opens nothing; otherwise the opener may open the browser", async () => {
  const asked: [string, boolean][] = [];
  const open = async (home: string, mayOpen: boolean) => void asked.push([home, mayOpen]);
  await withDesk(true, async (home) => {
    await openSignedInTab(home, { DESK_DEV_NO_OPEN: "1" }, open);
    expect(asked).toEqual([]);
    await openSignedInTab(home, {}, open);
    expect(asked).toEqual([[home, true]]);
  });
});

test("with the desk's sign-in peer check off, the tab isn't opened: the opener only prints the link", async () => {
  const asked: [string, boolean][] = [];
  await withDesk(false, async (home) => {
    await openSignedInTab(home, {}, async (home, mayOpen) => void asked.push([home, mayOpen]));
    expect(asked).toEqual([[home, false]]);
  });
});

test("a broken opener file costs the tab, not the launcher", async () => {
  const copy = join(base, "broken-opener");
  mkdirSync(join(copy, "cli"), { recursive: true });
  writeFileSync(join(copy, "dev.ts"), readFileSync(devPath, "utf8"));
  writeFileSync(join(copy, "cli/open.ts"), "export const broken = ;\n");
  const script = `
    const { openSignedInTab } = await import(${JSON.stringify(join(copy, "dev.ts"))});
    await openSignedInTab("/h", {}).then(() => console.log("opened"), () => console.log("tab failed"));
  `;
  const run = Bun.spawn(["bun", "--no-env-file", "-e", script], { env: { PATH: process.env.PATH!, HOME: base }, stdout: "pipe", stderr: "ignore" });
  expect((await new Response(run.stdout).text()).trim()).toBe("tab failed");
});
