// Split from machines.test.ts to keep that file under 500 lines.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMachines } from "../../src/machines/index.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { coreMigrations } from "../../src/store/events.ts";
import { freePort } from "../cli/run.ts";
import { adoptedBox, makeFakeBox, signInUrl, walkAdd } from "./fake-box.ts";

const savedHome = process.env.HOME;
const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-machines-home-")));
const home = join(fakeHome, ".desk");
beforeAll(() => {
  process.env.HOME = fakeHome;
});
afterAll(() => {
  process.env.HOME = savedHome;
});

let db: Database;
let fake: ReturnType<typeof makeFakeBox>;
let machines: ReturnType<typeof createMachines>;
let boxPort: number;
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  fake = makeFakeBox();
  boxPort = freePort();
  fake.answer({ replies: adoptedBox(boxPort) });
  const release = { checkout: null, execPath: "/nowhere", compiled: false };
  machines = createMachines({ db, node: "node-a", clock: createClock(), home, laptopPort: 14151, ports: { first: 14152, last: 65535 }, version: "0.1.0", release, ssh: fake.path, keygen: fake.path });
});
afterEach(() => machines.stop());

async function until(isTrue: () => boolean | Promise<boolean>) {
  for (let tries = 0; tries < 500 && !(await isTrue()); tries++) await Bun.sleep(20);
  expect(await isTrue()).toBe(true);
}

const addReady = () => walkAdd(machines);

const tunnelRuns = () => fake.runs().filter((argv) => argv.includes("-L"));

test("when an update moves the box's desk to another port, the tunnel follows and the link names that port", async () => {
  await machines.stop();
  const release = { checkout: null, execPath: "/nowhere", compiled: false };
  machines = createMachines({ db, node: "node-a", clock: createClock(), home, laptopPort: 14151, ports: { first: boxPort, last: boxPort + 40 }, version: "0.1.0", release, ssh: fake.path, keygen: fake.path });
  const id = await addReady();
  const releases = join(home, "releases", "0.1.0");
  mkdirSync(releases, { recursive: true });
  writeFileSync(join(releases, "desk-0.1.0-darwin-arm64"), "the binary");
  const hash = createHash("sha256").update("the binary").digest("hex");
  writeFileSync(join(releases, "SHASUMS256.txt"), `${hash}  desk-0.1.0-darwin-arm64\n`);
  const install = `.local/bin/desk service install --port ${boxPort}`;
  fake.answer({ replies: { ...adoptedBox(boxPort), shasum: { stdout: `${hash}  upload\n` }, [install]: { exitCode: 3 } } });
  await machines.start("update", id);
  for (const step of ["release", "upload", "check", "service", "service", "doctor"]) await machines.answer(id, step, "run");
  const moved = boxPort + 1;
  expect(machines.list()[0]!.port).toBe(moved);

  fake.answer({ replies: { ...adoptedBox(moved), ".local/bin/desk link": { stdout: signInUrl(moved) + "\n" } } });
  await until(() => machines.list()[0]!.state === "ready");
  expect(tunnelRuns().at(-1)).toContain(`127.0.0.1:${moved}:127.0.0.1:${moved}`);
  expect(await machines.open(id)).toBe(signInUrl(moved));
});
