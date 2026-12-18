import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkConfig, fingerprint, probeHostKey, writeKnownHosts } from "../../src/machines/known-hosts.ts";
import type { Machine } from "../../src/machines/records.ts";
import { makeFake } from "./fake-ssh.ts";

const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-known-hosts-home-")));
});
afterAll(() => {
  process.env.HOME = savedHome;
});

let ssh: ReturnType<typeof makeFake>;
let keygen: ReturnType<typeof makeFake>;
beforeEach(() => {
  ssh = makeFake("ssh");
  keygen = makeFake("ssh-keygen");
});

// A throwaway key; `ssh-keygen -lf` printed this fingerprint for it.
const BLOB = "AAAAC3NzaC1lZDI1NTE5AAAAIK6Xfa/DP7nkWecwFKyKBkjyaf4kxNUBrgNj/wZlHzL+";
const SHA256 = "SHA256:NjpcryW1r4vLQ7tfqeUSUR9+eqVfHZ7l6m/Qpqh1j7c";
const box = { id: "m-0123456789ab", dest: "alice@box" };
const where = { hostname: "box.example.com", port: 22, user: "alice" };
const probe = (at = where) => probeHostKey(box, at, { ssh: ssh.path, keygen: keygen.path });

test("fingerprint matches ssh-keygen -l", () => {
  expect(fingerprint(`desk-m-1 ssh-ed25519 ${BLOB}`)).toBe(SHA256);
});

test("the probe logs in with nothing, reads the key and leaves no file", async () => {
  ssh.answer({ exitCode: 255, stderr: "Permission denied.", knownHostsLine: `desk-${box.id} ssh-ed25519 ${BLOB}` });
  keygen.answer({ exitCode: 0, stdout: `# Host box.example.com found: line 3\nbox.example.com ssh-ed25519 ${BLOB}\n` });
  const key = await probe();
  expect(key).toEqual({ keyLine: `desk-${box.id} ssh-ed25519 ${BLOB}`, type: "ssh-ed25519", fingerprint: SHA256, yours: "matches" });

  const { argv } = ssh.runs()[0]!;
  const off = ["PubkeyAuthentication", "PasswordAuthentication", "KbdInteractiveAuthentication", "GSSAPIAuthentication", "HostbasedAuthentication"];
  for (const name of off) expect(argv).toContain(`${name}=no`);
  expect(argv).toContain("StrictHostKeyChecking=accept-new");
  expect(argv).toContain("HostKeyAlias=desk-m-0123456789ab");
  expect(argv).not.toContain("StrictHostKeyChecking=yes");
  expect(argv.join(" ")).not.toContain(join(process.env.HOME!, ".ssh"));
  expect(argv.join(" ")).not.toContain("machines/known_hosts");
  const throwaway = argv.find((arg) => arg.startsWith("UserKnownHostsFile="))!.split("=")[1]!;
  expect(existsSync(dirname(throwaway))).toBe(false);
  expect(argv.slice(-3)).toEqual(["--", "alice@box", "true"]);

  expect(keygen.runs()[0]!.argv).toEqual(["-F", "box.example.com", "-f", join(process.env.HOME!, ".ssh", "known_hosts")]);
});

test("your own known_hosts can differ from the box, or not know it", async () => {
  ssh.answer({ exitCode: 255, knownHostsLine: `desk-${box.id} ssh-ed25519 ${BLOB}` });
  keygen.answer({ exitCode: 0, stdout: "|1|salt|hash ssh-ed25519 AAAAother\n|1|salt|hash ssh-rsa AAAArsa\n" });
  expect((await probe()).yours).toBe("differs");
  keygen.answer({ exitCode: 0, stdout: "" });
  expect((await probe({ ...where, port: 2222 })).yours).toBe("none");
  expect(keygen.runs()[1]!.argv[1]).toBe("[box.example.com]:2222");
});

test("a host your ssh knows only under another key type differs, not unseen", async () => {
  ssh.answer({ exitCode: 255, knownHostsLine: `desk-${box.id} ssh-ed25519 ${BLOB}` });
  keygen.answer({ exitCode: 0, stdout: "box.example.com ssh-rsa AAAArsa\n" });
  expect((await probe()).yours).toBe("differs");
});

// A1-8: OpenSSH before 8.5 recorded the ecdsa key; desk's probe negotiates ed25519.
test("an unchanged box whose ecdsa key your ssh holds matches; another ecdsa key or none differs", async () => {
  const ecdsa = (blob: string) => `desk-${box.id} ecdsa-sha2-nistp256 ${blob}`;
  const boxKeys = { "ssh-ed25519": `desk-${box.id} ssh-ed25519 ${BLOB}`, "ecdsa-sha2-nistp256": ecdsa("AAAAecdsa") };
  ssh.answer({ exitCode: 255, knownHostsLine: boxKeys["ssh-ed25519"], keysByType: boxKeys });
  keygen.answer({ exitCode: 0, stdout: "box.example.com ecdsa-sha2-nistp256 AAAAecdsa\n" });
  expect((await probe()).yours).toBe("matches");
  keygen.answer({ exitCode: 0, stdout: "box.example.com ecdsa-sha2-nistp256 AAAAother\n" });
  expect((await probe()).yours).toBe("differs");
  keygen.answer({ exitCode: 0, stdout: "box.example.com ssh-rsa AAAArsa\n" });
  expect((await probe()).yours).toBe("differs");
  expect(ssh.runs().some((run) => run.argv.includes("HostKeyAlgorithms=ecdsa-sha2-nistp256"))).toBe(true);
});

test("a probe that captures no key, or a key for another alias, fails", async () => {
  ssh.answer({ exitCode: 255, stderr: "Connection refused" });
  await expect(probe()).rejects.toThrow("Connection refused");
  ssh.answer({ exitCode: 255, knownHostsLine: `desk-m-other ssh-ed25519 ${BLOB}` });
  await expect(probe()).rejects.toThrow("no host key");
  expect(keygen.runs()).toEqual([]);
});

test("checkConfig reads ssh -G and refuses forwards and a KnownHostsCommand", async () => {
  ssh.answer({ stdout: "user alice\nhostname box.example.com\nport 2222\nforwardagent no\n" });
  expect(await checkConfig("box", { ssh: ssh.path })).toEqual({ hostname: "box.example.com", port: 2222, user: "alice" });
  expect(ssh.runs()[0]!.argv).toEqual(["-G", "--", "box"]);
  for (const line of ["remoteforward 9000 [127.0.0.1]:22", "knownhostscommand /bin/echo %H", "LocalForward 1 a:2"]) {
    ssh.answer({ stdout: `user alice\nhostname box\nport 22\n${line}\n` });
    await expect(checkConfig("box", { ssh: ssh.path })).rejects.toThrow("won't use");
  }
});

test("desk's known_hosts holds trusted machines that aren't removed, 0600 in 0700", () => {
  const home = join(process.env.HOME!, ".desk");
  const machine = (id: string, removed: boolean, trusted: boolean): Machine => ({
    ...{ id, name: id, dest: "box", port: 14151, removed },
    ...(trusted ? { trusted: { keyLine: `desk-${id} ssh-ed25519 ${BLOB}`, fingerprint: SHA256, at: "0" } } : {}),
  });
  writeKnownHosts(home, [machine("m-1", false, true), machine("m-2", true, true), machine("m-3", false, false)]);
  const file = join(home, "machines", "known_hosts");
  expect(readFileSync(file, "utf8")).toBe(`desk-m-1 ssh-ed25519 ${BLOB}\n`);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
  writeKnownHosts(home, []);
  expect(readFileSync(file, "utf8")).toBe("");
});
