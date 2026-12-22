import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import packageJson from "../../package.json";
import { linkSocketPath, serveLinkSocket } from "../../src/http/link.ts";
import { type Host, runService } from "../../src/service/index.ts";
import { freePort } from "../cli/run.ts";
import { fakeHost, LINGER_ON } from "./host.ts";

const homes: string[] = [];
afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

function linuxHost(answers = {}) {
  const fake = fakeHost("linux", { ...LINGER_ON, ...answers });
  homes.push(fake.home);
  const unit = join(fake.home, "config", "systemd", "user", "desk.service");
  return { ...fake, unit };
}

const install = (host: Host, port: number, workspace?: string) => runService("install", { port, workspace, json: false }, host);

test("a path systemd or a plist would read differently is refused before anything runs", async () => {
  for (const bad of ["/opt/de%sk", "/opt/$HOME", "/opt/my desk", "/opt/it's", '/opt/"desk"', "/opt/<desk>"]) {
    const asBinary = linuxHost();
    asBinary.host.execPath = bad;
    expect(await install(asBinary.host, freePort())).toBe(1);
    expect(asBinary.printed[0]).toContain(JSON.stringify(bad));
    const asWorkspace = linuxHost();
    expect(await install(asWorkspace.host, freePort(), bad)).toBe(1);
    for (const fake of [asBinary, asWorkspace]) {
      expect(existsSync(fake.unit)).toBe(false);
      expect(fake.calls).toEqual([]);
    }
  }
});

test("a taken port exits 3 and writes nothing", async () => {
  const { host, unit, printed } = linuxHost();
  const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  try {
    expect(await install(host, taken.port!)).toBe(3);
    expect(printed).toEqual([`desk: port ${taken.port} is in use on 127.0.0.1; pick another with --port`]);
    expect(existsSync(unit)).toBe(false);
  } finally {
    taken.stop(true);
  }
});

test("installing again over the running service doesn't count its own port as taken", async () => {
  const fake = linuxHost({ "is-active": { code: 0 } });
  const port = freePort();
  expect(await install(fake.host, port)).toBe(0);
  const taken = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
  try {
    expect(await install(fake.host, port, "/srv/work")).toBe(0);
    expect(readFileSync(fake.unit, "utf8")).toContain(`--port ${port} --workspace /srv/work\n`);
    expect(fake.calls.at(-1)).toBe("/usr/bin/systemctl --user restart desk.service");
  } finally {
    taken.stop(true);
  }
});

test("status --json gives installed, running, port, version and linger", async () => {
  const fake = linuxHost({ "is-active": { code: 3 } });
  await runService("status", { port: 0, json: true }, fake.host);
  expect(JSON.parse(fake.printed[0]!)).toEqual({ installed: false, running: false, port: null, linger: true, version: packageJson.version });
  const port = freePort();
  await install(fake.host, port);
  fake.printed.length = 0;
  await runService("status", { port: 0, json: true }, fake.host);
  expect(JSON.parse(fake.printed[0]!)).toEqual({ installed: true, running: false, port, linger: true, version: packageJson.version });
  await runService("status", { port: 0, json: false }, fake.host);
  expect(fake.printed[1]).toBe(`desk service: on port ${port}, not running`);
});

test("a checkout can't install, and other systems are told what's supported", async () => {
  const checkout = linuxHost();
  checkout.host.compiled = false;
  expect(await install(checkout.host, freePort())).toBe(1);
  expect(checkout.printed).toEqual(["desk: install the desk binary first; a service can't run desk from a checkout"]);
  expect(checkout.calls).toEqual([]);
  const other = fakeHost("freebsd");
  homes.push(other.home);
  expect(await runService("status", { port: 0, json: true }, other.host)).toBe(1);
  expect(other.printed).toEqual(["desk: desk service runs on Linux and macOS, not freebsd"]);
});

test("a desk started by hand on ~/.desk stops the install, which exits 5 and writes nothing", async () => {
  const { host, unit, calls, printed, home } = linuxHost();
  mkdirSync(join(home, ".desk"), { mode: 0o700 });
  const byHand = serveLinkSocket(linkSocketPath(join(home, ".desk")), () => "http://127.0.0.1:4331/setup?code=ab");
  try {
    expect(await install(host, freePort())).toBe(5);
    expect(printed).toEqual([`desk: a desk you started by hand holds ${join(home, ".desk")}; stop it first, then install again`]);
    expect(existsSync(unit)).toBe(false);
    expect(calls.filter((call) => call.includes("systemctl"))).toEqual([]);
  } finally {
    byHand.stop(true);
  }
});

test("DESK_HOME picks the service's data folder, and the unit pins it, or ~/.desk without it", async () => {
  const chosen = linuxHost();
  chosen.host.env.DESK_HOME = join(chosen.home, "release-desk");
  expect(await install(chosen.host, freePort())).toBe(0);
  expect(readFileSync(chosen.unit, "utf8")).toContain(`Environment=DESK_HOME=${join(chosen.home, "release-desk")}\n`);
  const plain = linuxHost();
  expect(await install(plain.host, freePort())).toBe(0);
  expect(readFileSync(plain.unit, "utf8")).toContain(`Environment=DESK_HOME=${join(plain.home, ".desk")}\n`);
});

test("a desk started by hand on the DESK_HOME folder stops the install", async () => {
  const { host, unit, printed, home } = linuxHost();
  const folder = join(home, "dev-desk");
  mkdirSync(folder, { mode: 0o700 });
  host.env.DESK_HOME = folder;
  const byHand = serveLinkSocket(linkSocketPath(folder), () => "http://127.0.0.1:4331/setup?code=ab");
  try {
    expect(await install(host, freePort())).toBe(5);
    expect(printed).toEqual([`desk: a desk you started by hand holds ${folder}; stop it first, then install again`]);
    expect(existsSync(unit)).toBe(false);
  } finally {
    byHand.stop(true);
  }
});
