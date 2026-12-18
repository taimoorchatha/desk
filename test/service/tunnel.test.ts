import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkSocketPath, serveLinkSocket } from "../../src/http/link.ts";
import { runService } from "../../src/service/index.ts";
import { fingerprint, hostKeys } from "../../src/service/host-keys.ts";
import { tunnelText, tunnelTextWhenUp } from "../../src/service/tunnel.ts";
import { freePort, runDesk, startDesk, tempHome } from "../cli/run.ts";
import { fakeHost, LINGER_ON } from "./host.ts";

// Made once with `ssh-keygen -t ed25519` and `-t ecdsa`; the fingerprints are
// what `ssh-keygen -lf` printed for them.
const ED25519 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAID/UWJ/Ol1OrZREQ8ewly6ut6PU90zWVNQfWaMa/hyCx root@box";
const ED25519_SHA = "SHA256:zDxtjOQL3z11d/EJP3A57gKAOhB6LQ2XYEDwfH1Wzmw";
const ECDSA =
  "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBKs/Oaq9D/tV1fZ9bx4/ws+kHbqRsCbl+Iy901+9wZiiSnO55FZ8YDVTh3jhZBCrm3uMwNZn2xCODvTt0n5I5Lg=";
const ECDSA_SHA = "SHA256:6UvQKhZNg/mv2qPn3iGiEqa3n+HDVSzwV4EJOG28yHo";

const base = realpathSync(mkdtempSync(join(tmpdir(), "dk-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const LINK = "http://127.0.0.1:14151/setup?code=" + "ab".repeat(32);

test("a host key's fingerprint is the one ssh-keygen -l prints", () => {
  expect(fingerprint(ED25519)).toBe(ED25519_SHA);
  expect(fingerprint(ECDSA)).toBe(ECDSA_SHA);
});

test("the host keys are read from the folder's .pub files, ED25519 first", () => {
  const etc = join(base, "etc-ssh");
  mkdirSync(etc);
  writeFileSync(join(etc, "ssh_host_ecdsa_key.pub"), ECDSA + "\n");
  writeFileSync(join(etc, "ssh_host_ed25519_key.pub"), ED25519 + "\n");
  writeFileSync(join(etc, "ssh_host_ed25519_key"), "-----BEGIN OPENSSH PRIVATE KEY-----\n");
  expect(hostKeys(etc)).toEqual([
    { type: "ED25519", fingerprint: ED25519_SHA },
    { type: "ECDSA", fingerprint: ECDSA_SHA },
  ]);
  expect(hostKeys(join(base, "missing"))).toEqual([]);
});

test("the tunnel text gives the ssh line, the keys to expect and the link, and never turns checking off", () => {
  const keys = [{ type: "ED25519", fingerprint: ED25519_SHA }, { type: "ECDSA", fingerprint: ECDSA_SHA }];
  const text = tunnelText(LINK, "alice", "box", keys);
  expect(text).toBe(
    [
      "desk here listens on 127.0.0.1:14151 only. To open it from your laptop:",
      "1. On your laptop, run this and leave it open (use the name you ssh to):",
      "     ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:14151:127.0.0.1:14151 alice@box",
      "2. The first time, ssh shows this machine's key. It must be one of:",
      `     ED25519  ${ED25519_SHA}`,
      `     ECDSA    ${ECDSA_SHA}`,
      "   If ssh shows anything else, answer no: something may be in the middle.",
      "3. Then open this in your laptop's browser. It works once, within 10 minutes:",
      `     ${LINK}`,
      "If your laptop runs desk, `desk remote add alice@box` does all of this for you.",
    ].join("\n"),
  );
  expect(tunnelText(LINK, "alice", "box", [])).toContain("check it\n   here with `ssh-keygen -lf`");
  expect(text + tunnelText(LINK, "alice", "box", [])).not.toContain("StrictHostKeyChecking");
});

test("a host name that isn't a plain host is never printed into the laptop's command", () => {
  const evil = tunnelText(LINK, "alice", "box; touch /tmp/x #", []);
  expect(evil).not.toContain("touch");
  expect(evil).toContain("-L 127.0.0.1:14151:127.0.0.1:14151 USER@HOST\n");
  expect(evil).toContain("`desk remote add USER@HOST`");
  expect(tunnelText(LINK, "alice", "-oProxyCommand=x", [])).not.toContain("ProxyCommand");
});

test("desk link --tunnel prints the block for the running desk's port", async () => {
  const { base: deskBase, env } = tempHome();
  const port = freePort();
  const { proc } = await startDesk(["--port", String(port)], env);
  try {
    const run = runDesk(["link", "--tunnel"], env);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain(`-L 127.0.0.1:${port}:127.0.0.1:${port} `);
    expect(run.stdout).toMatch(new RegExp(`\n     http://127\\.0\\.0\\.1:${port}/setup\\?code=[0-9a-f]+\n`));
    expect(run.stdout).not.toContain("StrictHostKeyChecking");
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(deskBase, { recursive: true, force: true });
  }
}, 20_000);

test("service install run over SSH ends with the way in to the port it installed", async () => {
  const fake = fakeHost("linux", LINGER_ON);
  fake.host.env.SSH_CONNECTION = "10.0.0.2 50000 10.0.0.1 22";
  mkdirSync(join(fake.home, ".desk"), { mode: 0o700 });
  const port = freePort();
  const link = `http://127.0.0.1:${port}/setup?code=${"ab".repeat(32)}`;
  // The service's link socket opens only once systemctl has started it.
  let socket: ReturnType<typeof serveLinkSocket> | undefined;
  const run = fake.host.run;
  fake.host.run = (argv) => {
    if (argv.includes("--now")) socket = serveLinkSocket(linkSocketPath(join(fake.home, ".desk")), () => link);
    return run(argv);
  };
  try {
    expect(await runService("install", { port, json: false }, fake.host)).toBe(0);
    expect(fake.printed.at(-1)).toContain(`ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:${port}:127.0.0.1:${port} `);
    expect(fake.printed.at(-1)).toContain(`     ${link}\n`);
  } finally {
    socket?.stop(true);
    rmSync(fake.home, { recursive: true, force: true });
  }
});

test("a link for another port is never printed as the way in", async () => {
  const socketPath = join(base, "other.sock");
  const socket = serveLinkSocket(socketPath, () => LINK);
  try {
    expect(await tunnelTextWhenUp(socketPath, 14152, 2)).toBe(
      "desk: the service is still starting; run `desk link --tunnel` in a moment for how to open it from your laptop",
    );
    expect(await tunnelTextWhenUp(socketPath, 14151, 2)).toContain(`     ${LINK}\n`);
  } finally {
    socket.stop(true);
  }
});
