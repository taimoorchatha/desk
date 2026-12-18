import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMachines } from "../../src/machines/index.ts";
import { fingerprint } from "../../src/machines/known-hosts.ts";
import { listMachines, MACHINES_THREAD } from "../../src/machines/records.ts";
import { isPortFree } from "../../src/machines/tunnel.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { coreMigrations, threadEvents } from "../../src/store/events.ts";
import { freePort } from "../cli/run.ts";
import { adoptedBox, CODE, makeFakeBox, signInUrl, walkAdd } from "./fake-box.ts";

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
// A desk on this laptop; called again, it's that desk after a restart.
function startDesk() {
  const release = { checkout: null, execPath: "/nowhere", compiled: false };
  return createMachines({ db, node: "node-a", clock: createClock(), home, laptopPort: 14151, ports: { first: 14152, last: 65535 }, version: "0.1.0", release, ssh: fake.path, keygen: fake.path });
}
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  fake = makeFakeBox();
  boxPort = freePort();
  fake.answer({ replies: adoptedBox(boxPort) });
  machines = startDesk();
});
afterEach(() => machines.stop());

async function until(isTrue: () => boolean | Promise<boolean>) {
  for (let tries = 0; tries < 500 && !(await isTrue()); tries++) await Bun.sleep(20);
  expect(await isTrue()).toBe(true);
}

const addReady = () => walkAdd(machines);

const tunnelRuns = () => fake.runs().filter((argv) => argv.includes("-L"));

const stepsRecorded = () => threadEvents(db, MACHINES_THREAD).filter((event) => event.type === "machine.step").map((event) => event.data);

test("an add asks about the host key, pins it, and runs the box's steps through the runner", async () => {
  const id = await machines.add("alice@box");
  expect(machines.list()).toEqual([{ id, name: "box", dest: "alice@box", port: expect.any(Number), state: "setting-up", why: undefined, version: undefined, laptopVersion: "0.1.0" }]);
  expect(machines.view(id)!.steps[0]).toMatchObject({ id: "config", commands: ["ssh -G alice@box"], state: "waiting" });
  expect(fake.runs()).toEqual([]);

  expect(await machines.answer(id, "config", "run")).toBeNull();
  const shown = machines.view(id)!.steps.find((step) => step.id === "host-key")!.fingerprint!;
  const keyLine = `desk-${id} ssh-ed25519 AAAAkey1`;
  expect(shown).toEqual({ type: "ssh-ed25519", sha256: fingerprint(keyLine), yours: "none" });
  expect(await machines.answer(id, "host-key", "trust", "SHA256:another")).toBe("that isn't the key desk showed you");
  expect(listMachines(db)[0]!.trusted).toBeUndefined();

  expect(await machines.answer(id, "host-key", "trust", shown.sha256)).toBeNull();
  expect(readFileSync(join(home, "machines", "known_hosts"), "utf8")).toBe(keyLine + "\n");
  expect(listMachines(db)[0]!.trusted).toMatchObject({ keyLine, fingerprint: shown.sha256 });

  for (const step of ["login", "read", "doctor"]) expect(await machines.answer(id, step, "run")).toBeNull();
  const view = machines.view(id)!;
  expect(view.current).toBe("tunnel");
  expect(view.steps.find((step) => step.id === "tunnel")!.commands).toEqual([`ssh -L 127.0.0.1:${boxPort}:127.0.0.1:${boxPort} alice@box cat`]);
  expect(stepsRecorded()).toMatchObject([{ id, step: "config", exitCode: 0 }, { step: "host-key" }, { step: "login" }, { step: "read" }, { step: "doctor" }]);

  const login = fake.runs().find((argv) => argv.at(-1) === "true" && argv.includes("StrictHostKeyChecking=yes"))!;
  expect(login.slice(-3)).toEqual(["--", "alice@box", "true"]);
  expect(login).toContain(`HostKeyAlias=desk-${id}`);
  expect(login).toContain(`UserKnownHostsFile=${home}/machines/known_hosts`);
});

test("a destination that could carry an option or a shell character is refused before any ssh runs", async () => {
  for (const dest of ["-oProxyCommand=touch /tmp/x", "a;touch /tmp/x", "alice@box:22", ""]) {
    await expect(machines.add(dest)).rejects.toThrow("[user@]host");
  }
  expect(fake.runs()).toEqual([]);
  expect(machines.list()).toEqual([]);
});

test("each machine gets its own name and a port nothing here uses, and a destination is added once", async () => {
  await machines.add("alice@box");
  await machines.add("bob@box");
  await expect(machines.add("alice@box")).rejects.toThrow("alice@box is already a machine here, named box");
  for (const name of ["box", "Studio", "a b", "-x", ""]) await expect(machines.add("carol@box", name)).rejects.toThrow("a machine's name is");
  await machines.add("carol@box", "studio");
  const [first, second, third] = machines.list();
  expect([first!.name, second!.name, third!.name]).toEqual(["box", "box-2", "studio"]);
  // 14151 is this laptop's own port in these tests.
  expect(first!.port).toBeGreaterThan(14151);
  expect(second!.port).toBeGreaterThan(first!.port);
});

test("a removed machine's port is never given to the next machine", async () => {
  const first = await machines.add("alice@box");
  const firstPort = machines.list()[0]!.port;
  expect(await machines.start("remove", first)).toBeNull();
  expect(machines.list()).toEqual([]);
  await machines.add("bob@other");
  expect(machines.list()[0]!.port).toBeGreaterThan(firstPort);
});

// A port is a browser origin with a cookie: any port another machine had stays that machine's.
test("a port a machine moved off is never given to the next machine", async () => {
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
  expect(machines.list()[0]!.port).toBe(boxPort + 1);

  // After a restart, the old port is free here and only the log remembers it.
  await machines.stop();
  await until(() => isPortFree(boxPort));
  machines = createMachines({ db, node: "node-a", clock: createClock(), home, laptopPort: 14151, ports: { first: boxPort, last: boxPort + 40 }, version: "0.1.0", release, ssh: fake.path, keygen: fake.path });
  fake.answer({ replies: adoptedBox(boxPort) });
  await machines.add("bob@other");
  const given = machines.list().find((machine) => machine.dest === "bob@other")!.port;
  expect(given).toBe(boxPort + 2);
});

test("a box can't adopt the port given to a machine added after its setup began", async () => {
  const first = await machines.add("alice@box");
  const second = await machines.add("bob@other");
  const secondPort = machines.list().find((machine) => machine.id === second)!.port;
  fake.answer({ replies: adoptedBox(secondPort) });
  await machines.answer(first, "config", "run");
  const shown = machines.view(first)!.steps.find((step) => step.id === "host-key")!.fingerprint!;
  await machines.answer(first, "host-key", "trust", shown.sha256);
  for (const step of ["login", "read", "doctor", "tunnel"]) await machines.answer(first, step, "run");
  const ports = machines.list().map((machine) => machine.port);
  expect(new Set(ports).size).toBe(ports.length);
});

test("the ports run out at the end of the range, and an add says so", async () => {
  const only = freePort();
  const small = createMachines({ db, node: "node-a", clock: createClock(), home, laptopPort: 14151, ports: { first: only, last: only }, version: "0.1.0", release: { checkout: null, execPath: "/nowhere", compiled: false }, ssh: fake.path, keygen: fake.path });
  await small.add("alice@box");
  await expect(small.add("bob@other")).rejects.toThrow(`no port from ${only} to ${only} is free`);
});

test("two adds at once still give each destination one machine, with its own name and port", async () => {
  // A double click on Add: the second one meets the first's record.
  const twice = await Promise.allSettled([machines.add("alice@box"), machines.add("alice@box")]);
  expect(twice.map((each) => each.status)).toEqual(["fulfilled", "rejected"]);
  expect((twice[1] as PromiseRejectedResult).reason.message).toBe("alice@box is already a machine here, named box");

  await Promise.all([machines.add("bob@box"), machines.add("carol@box")]);
  const [first, second, third] = machines.list();
  expect([first!.name, second!.name, third!.name]).toEqual(["box", "box-2", "box-3"]);
  expect(new Set([first!.port, second!.port, third!.port]).size).toBe(3);
});

test("an answer for a machine with no setup open is refused", async () => {
  expect(await machines.answer("m-000000000000", "config", "run")).toBe("no setup is open for that machine");
});

test("a finished add is ready on the box's port, and its tunnel opens again when desk restarts", async () => {
  const id = await addReady();
  // The open card stays up, with its link, for as long as the code works.
  expect(machines.view(id)).toMatchObject({ current: "open", done: false });
  expect(machines.view(id)!.steps.at(-1)).toMatchObject({ id: "open", url: signInUrl(boxPort) });
  expect(machines.list()[0]).toMatchObject({ state: "ready", port: boxPort, version: "0.0.9" });
  expect(listMachines(db)[0]!.read).toEqual({ os: "Darwin", arch: "arm64", user: "alice", init: "launchd" });
  expect(await isPortFree(boxPort)).toBe(false);

  await machines.stop();
  await until(() => isPortFree(boxPort));
  machines = startDesk();
  expect(machines.list()[0]!.state).toBe("offline");
  machines.startTunnels();
  expect(machines.list()[0]!.state).toBe("connecting");
  await until(() => machines.list()[0]!.state === "ready");
  // Looking at a set-up machine's steps starts nothing.
  expect(await machines.setupOf(id)).toBeNull();
});

test("a changed host key stops the steps and the tunnel, and the next check shows both keys", async () => {
  const id = await addReady();
  const oldKey = fingerprint(`desk-${id} ssh-ed25519 AAAAkey1`);
  fake.answer({ exitCode: 255, log: "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\n", key: "AAAAkey2" });
  expect(await machines.start("remove", id)).toBeNull();
  await machines.answer(id, "tunnel-stop", "skip");
  await machines.answer(id, "uninstall", "run");
  expect(machines.view(id)!.done).toBe(true);
  expect(machines.list()[0]!.state).toBe("host-key-changed");
  await until(() => isPortFree(boxPort));

  // "Check the new key": a fresh add, whose trust card shows the key trusted before.
  expect((await machines.setupOf(id))!.current).toBe("config");
  await machines.answer(id, "config", "run");
  const card = machines.view(id)!.steps.find((step) => step.id === "host-key")!;
  const newKey = fingerprint(`desk-${id} ssh-ed25519 AAAAkey2`);
  expect(card.fingerprint!.sha256).toBe(newKey);
  expect(card.previous).toEqual({ sha256: oldKey, trustedAt: expect.stringMatching(/^\d{1,2} \w{3} \d{4}$/) });
  expect(await machines.answer(id, "host-key", "trust", oldKey)).toBe("that isn't the key desk showed you");
  await machines.answer(id, "host-key", "trust", newKey);
  expect(readFileSync(join(home, "machines", "known_hosts"), "utf8")).toBe(`desk-${id} ssh-ed25519 AAAAkey2\n`);
});

test("a tunnel that meets a changed key at start-up marks the machine and never retries", async () => {
  const id = await addReady();
  await machines.stop();
  await until(() => isPortFree(boxPort));
  fake.answer({ exitCode: 255, log: "Host key verification failed.\n", key: "AAAAkey2" });
  const before = tunnelRuns().length;
  machines = startDesk();
  machines.startTunnels();
  await until(() => machines.list()[0]!.state === "host-key-changed");
  await Bun.sleep(200);
  expect(tunnelRuns().length).toBe(before + 1);
  expect((await machines.setupOf(id))!.kind).toBe("add");

  // The mark stays until the owner trusts a key; then the machine reads as being set up again.
  await machines.answer(id, "config", "run");
  expect(machines.list()[0]!.state).toBe("host-key-changed");
  await machines.answer(id, "host-key", "trust", machines.view(id)!.steps[1]!.fingerprint!.sha256);
  expect(machines.list()[0]!.state).toBe("setting-up");
});

test("a tunnel doesn't start once the destination's config gains a forward, and the machine says why", async () => {
  const id = await addReady();
  await machines.stop();
  await until(() => isPortFree(boxPort));
  fake.answer({ replies: adoptedBox(boxPort), config: "localforward 0.0.0.0:4395 [127.0.0.1]:4392" });
  const before = tunnelRuns().length;
  machines = startDesk();
  machines.startTunnels();
  const why = "your ~/.ssh/config gives alice@box localforward; desk won't use a destination that does";
  await until(() => machines.list()[0]!.why === why);
  expect(machines.list()[0]!.state).toBe("offline");
  expect(tunnelRuns().length).toBe(before);
  await expect(machines.open(id)).rejects.toThrow(`box is offline; ${why}`);
});

test("the tunnel step says why when the config gained a forward since the config step", async () => {
  const id = await machines.add("alice@box");
  await machines.answer(id, "config", "run");
  await machines.answer(id, "host-key", "trust", machines.view(id)!.steps[1]!.fingerprint!.sha256);
  for (const step of ["login", "read", "doctor"]) await machines.answer(id, step, "run");
  fake.answer({ replies: adoptedBox(boxPort), config: "remoteforward 4396 [127.0.0.1]:4330" });
  await machines.answer(id, "tunnel", "run");
  expect(machines.view(id)).toMatchObject({ current: "tunnel", done: false });
  expect(machines.view(id)!.output).toContain("Open the tunnel: your ~/.ssh/config gives alice@box remoteforward; desk won't use a destination that does");
  expect(tunnelRuns()).toEqual([]);
});

test("an update needs a set-up machine and no setup in progress, and stands on what the add read", async () => {
  const id = await machines.add("alice@box");
  expect(await machines.start("update", id)).toBe("box has a setup in progress; finish or stop it first");
  await machines.answer(id, "config", "stop");
  expect(machines.list()[0]!.state).toBe("failed");
  expect(await machines.start("update", id)).toBe("finish setting box up before you update it");
  expect(await machines.start("update", "m-000000000000")).toBe("no such machine");
  await machines.start("remove", id);

  const ready = await addReady();
  expect(await machines.start("update", ready)).toBeNull();
  const view = machines.view(ready)!;
  expect(view.kind).toBe("update");
  // Darwin's hash command, from the machine.read the add saved.
  expect(view.steps.find((step) => step.id === "check")!.commands[0]).toStartWith("ssh alice@box shasum -a 256 ");
  expect(machines.list()[0]!.state).toBe("setting-up");
});

test("a machine whose key was never trusted is forgotten without any ssh", async () => {
  // Even with its setup still open: nothing of it can have reached the box.
  const id = await machines.add("alice@box");
  expect(await machines.start("remove", id)).toBeNull();
  expect(machines.list()).toEqual([]);
  expect(fake.runs()).toEqual([]);
  expect(await machines.setupOf(id)).toBeNull();
});

test("a remove stops the tunnel, runs the box's steps, and forgets the machine and its pinned key", async () => {
  const id = await addReady();
  expect(await machines.start("remove", id)).toBeNull();
  for (const step of ["tunnel-stop", "uninstall", "rm-binary"]) expect(await machines.answer(id, step, "run")).toBeNull();
  await machines.answer(id, "rm-data", "skip");
  await machines.answer(id, "leftovers", "run");
  expect(machines.list()).toEqual([]);
  expect(readFileSync(join(home, "machines", "known_hosts"), "utf8")).toBe("");
  expect(await isPortFree(boxPort)).toBe(true);
  expect((await machines.setupOf(id))!.done).toBe(true);
});

test("a machine whose key changed is forgotten here, without asking the box or trusting the new key", async () => {
  const id = await addReady();
  fake.answer({ exitCode: 255, log: "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\n", key: "AAAAkey2" });
  // The remove that meets the changed key ends there, as any setup does.
  await machines.start("remove", id);
  await machines.answer(id, "tunnel-stop", "run");
  await machines.answer(id, "uninstall", "run");
  expect(machines.list()[0]!.state).toBe("host-key-changed");

  const before = fake.runs().length;
  expect(await machines.start("remove", id)).toBeNull();
  expect(machines.view(id)!.steps.map((step) => [step.id, step.commands])).toEqual([["tunnel-stop", []], ["leftovers", []]]);
  expect(machines.view(id)!.steps[1]!.why).toContain("desk won't log in to it");
  await machines.answer(id, "tunnel-stop", "run");
  await machines.answer(id, "leftovers", "run");

  expect(machines.list()).toEqual([]);
  expect(readFileSync(join(home, "machines", "known_hosts"), "utf8")).toBe("");
  expect(fake.runs().length).toBe(before);
  expect(machines.view(id)!.steps[1]!.why).toBe("Still there: maybe a service, a binary and data on the box, which desk couldn't check.");
});

test("a remove stopped after its tunnel step leaves the machine its tunnel", async () => {
  const id = await addReady();
  await machines.start("remove", id);
  await machines.answer(id, "tunnel-stop", "run");
  await until(() => isPortFree(boxPort));
  await machines.answer(id, "uninstall", "stop");

  await until(() => machines.list()[0]!.state === "ready");
  expect(tunnelRuns()).toHaveLength(2);
  expect(await machines.open(id)).toBe(signInUrl(boxPort));
});

test("an add whose tunnel step was skipped still gets its tunnel", async () => {
  await walkAdd(machines, "skip");
  await until(() => machines.list()[0]!.state === "ready");
});

test("a finished update uploads this laptop's release, checked by hash, and records its version", async () => {
  const id = await addReady();
  const releases = join(home, "releases", "0.1.0");
  mkdirSync(releases, { recursive: true });
  writeFileSync(join(releases, "desk-0.1.0-darwin-arm64"), "the binary");
  const hash = createHash("sha256").update("the binary").digest("hex");
  writeFileSync(join(releases, "SHASUMS256.txt"), `${hash}  desk-0.1.0-darwin-arm64\n`);
  fake.answer({ replies: { ...adoptedBox(boxPort), shasum: { stdout: `${hash}  upload\n` } } });

  await machines.start("update", id);
  for (const step of ["release", "upload", "check", "service", "doctor"]) expect(await machines.answer(id, step, "run")).toBeNull();
  expect(machines.view(id)!.done).toBe(true);
  expect(machines.list()[0]).toMatchObject({ version: "0.1.0", port: boxPort });
});

test("the sign-in link is built here from the box's code, which never reaches the log or the output", async () => {
  const id = await addReady();
  expect(await machines.open(id)).toBe(signInUrl(boxPort));
  expect(stepsRecorded().filter((step) => (step as { step: string }).step === "open")).toMatchObject([{ id, exitCode: 0 }, { id, exitCode: 0 }]);
  expect(JSON.stringify(threadEvents(db, MACHINES_THREAD))).not.toContain(CODE);
  expect(machines.view(id)!.output).not.toContain(CODE);

  // A desk the owner installed on the box's PATH answers when .local/bin has none.
  fake.answer({ replies: { ".local/bin/desk link": { exitCode: 127 }, "desk link": { stdout: signInUrl(boxPort) } } });
  expect(await machines.open(id)).toBe(signInUrl(boxPort));

  // The box's desk honours a code for ten minutes; after that the card's link is gone.
  setSystemTime(new Date(Date.now() + 11 * 60_000));
  expect(machines.view(id)).toMatchObject({ current: "open", done: true });
  expect(machines.view(id)!.steps.at(-1)!.url).toBeUndefined();
  setSystemTime();
});

test("a box that answers anything but its own sign-in link gets nothing opened", async () => {
  const id = await addReady();
  const elsewhere = [
    `https://evil.example/setup?code=${CODE}`,
    `http://127.0.0.1:${boxPort + 1}/setup?code=${CODE}`,
    `${signInUrl(boxPort)}&next=https://evil.example`,
    `${signInUrl(boxPort)}\nhttps://evil.example`,
    `http://127.0.0.1:${boxPort}/setup?code=${CODE.toUpperCase()}`,
    `http://127.0.0.1:${boxPort}@evil.example/setup?code=${CODE}`,
    "",
  ];
  for (const stdout of elsewhere) {
    fake.answer({ replies: { ".local/bin/desk link": { stdout } } });
    await expect(machines.open(id)).rejects.toThrow(`box's desk gave no sign-in link for port ${boxPort}`);
  }
});

test("an add whose box gives no link says why on the open card", async () => {
  fake.answer({ replies: { ...adoptedBox(boxPort), ".local/bin/desk link": { exitCode: 1 } } });
  const id = await addReady();
  const card = machines.view(id)!.steps.at(-1)!;
  expect(card.url).toBeUndefined();
  expect(card.why).toBe(`box's desk gave no sign-in link for port ${boxPort} (desk link exited with 1)`);
  expect(machines.list()[0]!.state).toBe("ready");
});

test("open asks nothing of a box that isn't ready, and a changed key there stops its tunnel", async () => {
  const waiting = await machines.add("bob@other");
  await expect(machines.open(waiting)).rejects.toThrow("other is setting up; its desk opens once its tunnel is up");
  await expect(machines.open("m-000000000000")).rejects.toThrow("no such machine");
  expect(fake.runs()).toEqual([]);

  const id = await addReady();
  fake.answer({ exitCode: 255, log: "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\n", key: "AAAAkey2" });
  await expect(machines.open(id)).rejects.toThrow("box answered with a different host key than the one you trusted");
  expect(machines.list().find((machine) => machine.id === id)!.state).toBe("host-key-changed");
  await until(() => isPortFree(boxPort));
  const before = fake.runs().length;
  await expect(machines.open(id)).rejects.toThrow("desk won't connect until you check the new key");
  expect(fake.runs().length).toBe(before);
});

test("a setup's end is shown once before a fresh one starts, and a key the owner declines stays marked", async () => {
  const id = await addReady();
  fake.answer({ exitCode: 255, log: "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\n", key: "AAAAkey2" });
  await machines.start("remove", id);
  await machines.answer(id, "tunnel-stop", "skip");
  await machines.answer(id, "uninstall", "run");
  // A page still reading the remove sees how it ended; asking again is "Check the new key".
  expect(await machines.setupOf(id)).toMatchObject({ kind: "remove", done: true });
  expect(await machines.setupOf(id)).toMatchObject({ kind: "add", current: "config", done: false });
  expect(await machines.setupOf(id)).toMatchObject({ kind: "add", current: "config", done: false });

  await machines.answer(id, "config", "run");
  await machines.answer(id, "host-key", "stop");
  expect(machines.list()[0]!.state).toBe("host-key-changed");
  await expect(machines.open(id)).rejects.toThrow("desk won't connect until you check the new key");
});

test("while the box is asked for its link, the open card reads as running, not done", async () => {
  fake.answer({ replies: { ...adoptedBox(boxPort), ".local/bin/desk link": { stdout: signInUrl(boxPort), delayMs: 500 } } });
  const id = await machines.add("alice@box");
  await machines.answer(id, "config", "run");
  await machines.answer(id, "host-key", "trust", machines.view(id)!.steps[1]!.fingerprint!.sha256);
  for (const step of ["login", "read", "doctor"]) await machines.answer(id, step, "run");
  const answering = machines.answer(id, "tunnel", "run");
  await until(() => machines.view(id)!.current === "open");
  expect(machines.view(id)).toMatchObject({ done: false });
  expect(machines.view(id)!.steps.at(-1)).toMatchObject({ id: "open", state: "running" });
  expect(machines.view(id)!.steps.at(-1)!.url).toBeUndefined();

  await answering;
  expect(machines.view(id)!.steps.at(-1)).toMatchObject({ state: "waiting", url: signInUrl(boxPort) });
});

// A1-5: a link is only good while desk's own tunnel carries its port; otherwise whatever listens there gets the code.
const tunnelPid = (id: string) => Number(readFileSync(join(home, "machines", `${id}.tunnel.pid`), "utf8"));

function squat(port: number, caught: string[]) {
  const handle = (req: Request) => {
    caught.push(new URL(req.url).search);
    return new Response("Unauthorized", { status: 401 });
  };
  return Bun.serve({ hostname: "127.0.0.1", port, fetch: handle });
}

test("the Open card drops its link once the tunnel is gone and another program holds the port", async () => {
  const id = await addReady();
  expect(machines.view(id)!.steps.at(-1)).toMatchObject({ id: "open", url: signInUrl(boxPort) });
  process.kill(tunnelPid(id), "SIGKILL");
  await until(() => isPortFree(boxPort));
  const squatter = squat(boxPort, []);
  try {
    await until(() => machines.list()[0]!.state === "port-taken");
    expect(machines.view(id)!.steps.at(-1)!.url).toBeUndefined();
  } finally {
    squatter.stop(true);
  }
});

test("open refuses a link when the tunnel stopped being up while the box was asked", async () => {
  const id = await addReady();
  fake.answer({ replies: { ...adoptedBox(boxPort), ".local/bin/desk link": { stdout: signInUrl(boxPort) + "\n", delayMs: 2000 } } });
  const opening = machines.open(id).then((url) => url, (error: Error) => error.message);
  await Bun.sleep(300);
  process.kill(tunnelPid(id), "SIGKILL");
  await until(() => isPortFree(boxPort));
  const squatter = squat(boxPort, []);
  try {
    expect(await opening).toContain("tunnel stopped while its desk was asked for a link");
  } finally {
    squatter.stop(true);
  }
});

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
