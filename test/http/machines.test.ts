// The machines routes, as Settings → Machines calls them, against a fake ssh.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkSocketPath, requestLink, serveLinkSocket } from "../../src/http/link.ts";
import { askMachines, createMachineRoutes, machinesHandler } from "../../src/http/machines.ts";
import { createMachines, type Machines } from "../../src/machines/index.ts";
import { freePort, signIn, startDesk as startRealDesk, tempHome } from "../cli/run.ts";
import { makeFakeBox } from "../machines/fake-box.ts";
import { startDesk } from "./server.ts";

const savedHome = process.env.HOME;
const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-machine-routes-")));
beforeAll(() => {
  process.env.HOME = fakeHome;
});
afterAll(() => {
  process.env.HOME = savedHome;
});

let desk: ReturnType<typeof startDesk>;
let machines: Machines;
let fake: ReturnType<typeof makeFakeBox>;
beforeEach(() => {
  fake = makeFakeBox();
});
afterEach(() => desk.stop());

function deskWithMachines(signedIn = true) {
  desk = startDesk({
    signedIn,
    extraRoutes: (guard, { db, node, clock }) => {
      const release = { checkout: null, execPath: "/nowhere", compiled: false };
      machines = createMachines({ db, node, clock, home: join(fakeHome, ".desk"), laptopPort: 14151, ports: { first: 14152, last: 65535 }, version: "0.1.0", release, ssh: fake.path, keygen: fake.path });
      return createMachineRoutes({ guard, machines });
    },
  });
  return desk;
}

test("the machines routes are owner routes: no session, no answer", async () => {
  const { api, host, headers } = deskWithMachines(false);
  for (const path of ["/api/machines", "/api/machines/m-1/setup"]) expect((await api(path)).status).toBe(401);
  expect((await api("/api/machines", { dest: "alice@box" })).status).toBe(401);
  const foreign = { ...headers, origin: "http://evil.example", "content-type": "application/json" };
  const post = await fetch(`http://${host}/api/machines`, { method: "POST", headers: foreign, body: "{}" });
  expect(post.status).toBe(403);
  expect(post.headers.get("x-content-type-options")).toBe("nosniff");
  expect(fake.runs()).toEqual([]);
});

test("the page adds a machine, reads its setup and answers its steps", async () => {
  const { api } = deskWithMachines();
  const { id } = await (await api("/api/machines", { dest: "alice@box" })).json();
  const listed = await (await api("/api/machines")).json();
  expect(listed).toEqual({ machines: [{ id, name: "box", dest: "alice@box", port: expect.any(Number), state: "setting-up", laptopVersion: "0.1.0" }] });

  const setup = await (await api(`/api/machines/${id}/setup`)).json();
  expect(setup).toMatchObject({ kind: "add", auto: false, current: "config", done: false, output: "" });
  expect(setup.steps[0]).toMatchObject({ id: "config", kind: "run", commands: ["ssh -G alice@box"], state: "waiting" });

  const probed = await (await api(`/api/machines/${id}/answer`, { step: "config", answer: "run" })).json();
  const card = probed.steps.find((step: { id: string }) => step.id === "host-key");
  expect(probed.current).toBe("host-key");
  expect(card.fingerprint).toMatchObject({ type: "ssh-ed25519", yours: "none" });

  const stale = await api(`/api/machines/${id}/answer`, { step: "host-key", answer: "trust", fingerprint: "SHA256:stale" });
  expect([stale.status, await stale.text()]).toEqual([409, "that isn't the key desk showed you"]);
  const trusted = await api(`/api/machines/${id}/answer`, { step: "host-key", answer: "trust", fingerprint: card.fingerprint.sha256 });
  expect((await trusted.json()).current).toBe("login");

  const refused = await api(`/api/machines/${id}/update`, {});
  expect([refused.status, await refused.text()]).toEqual([409, "box has a setup in progress; finish or stop it first"]);
});

test("a bad destination, a bad answer and an unknown path are refused, and nothing reaches ssh", async () => {
  const { api } = deskWithMachines();
  const injected = await api("/api/machines", { dest: "-oProxyCommand=touch /tmp/x" });
  expect([injected.status, await injected.text()]).toEqual([400, expect.stringContaining("[user@]host")]);
  expect((await api("/api/machines", { host: "box" })).status).toBe(400);
  expect((await api("/api/machines/m-1/answer", { step: "config", answer: "format-the-disk" })).status).toBe(400);
  expect((await api("/api/machines/m-1/answer", { step: "config", answer: "run" })).status).toBe(409);
  expect((await api("/api/machines/m-1/setup")).status).toBe(404);
  expect((await api("/api/machines/m-1/shell", {})).status).toBe(404);
  expect((await api("/api/machines/m-1/remove", {})).status).toBe(409);
  const unopened = await api("/api/machines/m-1/open", {});
  expect([unopened.status, await unopened.text()]).toEqual([409, "no such machine"]);
  expect(fake.runs()).toEqual([]);
});

test("a step slower than a request should wait answers as running, and the setup says when it ends", async () => {
  deskWithMachines();
  const id = await machines.add("alice@box");
  await machines.answer(id, "config", "run");
  const key = machines.view(id)!.steps.find((step) => step.id === "host-key")!.fingerprint!.sha256;
  await machines.answer(id, "host-key", "trust", key);
  fake.answer({ replies: { true: { delayMs: 600 } } });

  const handle = machinesHandler(machines, 50);
  const post = (body: unknown) => new Request("http://desk/", { method: "POST", body: JSON.stringify(body) });
  const running = await (await handle(post({ step: "login", answer: "run" }), `/${id}/answer`)).json();
  expect(running.steps.find((step: { id: string }) => step.id === "login").state).toBe("running");
  const busy = await handle(post({ step: "login", answer: "run" }), `/${id}/answer`);
  expect([busy.status, await busy.text()]).toEqual([409, "a step is running"]);

  let view = running;
  for (let tries = 0; tries < 200 && view.current === "login"; tries++) {
    await Bun.sleep(50);
    view = await (await handle(new Request("http://desk/"), `/${id}/setup`)).json();
  }
  expect(view.current).toBe("read");
});

test("desk itself serves the machines routes behind the guard, and with no machines starts no ssh", async () => {
  const { base, env } = tempHome();
  const port = freePort();
  const { proc, setupUrl } = await startRealDesk(["--port", String(port)], env);
  try {
    const url = `http://127.0.0.1:${port}/api/machines`;
    expect((await fetch(url)).status).toBe(401);
    const signedIn = await fetch(url, { headers: await signIn(setupUrl) });
    expect(await signedIn.json()).toEqual({ machines: [] });
    expect(signedIn.headers.get("cache-control")).toBe("no-store");
    expect(await askMachines(linkSocketPath(env.DESK_HOME!), "")).toEqual({ machines: [] });
    expect(existsSync(join(env.DESK_HOME!, "machines"))).toBe(false);
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(base, { recursive: true, force: true });
  }
}, 20_000);

test("`desk remote` reaches the same handlers on link.sock, the owner-only socket", async () => {
  deskWithMachines();
  // Short, because a unix socket path must fit in about 100 bytes.
  const socket = linkSocketPath(realpathSync(mkdtempSync(join(tmpdir(), "dk-"))));
  const server = serveLinkSocket(socket, () => "a-link", machinesHandler(machines));
  try {
    expect(statSync(socket).mode & 0o777).toBe(0o600);
    const { id } = await askMachines(socket, "", { dest: "alice@box" });
    expect((await askMachines(socket, "")).machines).toMatchObject([{ id, name: "box", state: "setting-up" }]);
    expect((await askMachines(socket, `/${id}/setup`)).current).toBe("config");
    expect((await askMachines(socket, `/${id}/answer`, { step: "config", answer: "run" })).current).toBe("host-key");

    await expect(askMachines(socket, "", { dest: "a;touch /tmp/x" })).rejects.toThrow("[user@]host");
    await expect(askMachines(socket, `/${id}/answer`, { step: "login", answer: "run" })).rejects.toThrow("login isn't the current step");
    expect(await requestLink(socket)).toBe("a-link");
    expect((await fetch("http://desk/machinery", { unix: socket })).status).toBe(404);
  } finally {
    server.stop(true);
  }
});

test("a link socket given no machines handler has no machines door", async () => {
  const socket = linkSocketPath(realpathSync(mkdtempSync(join(tmpdir(), "dk-"))));
  const server = serveLinkSocket(socket, () => "a-link");
  try {
    expect((await fetch("http://desk/machines", { unix: socket })).status).toBe(404);
  } finally {
    server.stop(true);
  }
});

test("with no desk running, the terminal is told how to start one or go without", async () => {
  const told = "desk isn't running on this laptop. Start it with `desk`, or run `desk link --tunnel` on the box and follow what it prints.";
  await expect(askMachines(linkSocketPath(join(fakeHome, "none")), "")).rejects.toThrow(told);
});
