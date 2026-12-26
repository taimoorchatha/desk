// Keys and credentials files are hidden from sandboxed commands as .env
// files are (docs/security/audit.md B-16), unless the owner turns readEnvFiles
// on for the workspace. The list itself is src/sandbox/secret-files.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { config } from "../../src/config.ts";
import { localPolicy } from "../../src/connectors/local.ts";
import { checkPolicy } from "../../src/sandbox/check-policy.ts";
import { defaultPolicy, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { isSecretFile, isSecretFolder, SECRET_RG_EXCLUDES, secretsAtTop } from "../../src/sandbox/secret-files.ts";
import type { SandboxPolicy } from "../../src/types.ts";
import { skipWithoutSandbox } from "./required.ts";

describe("which files are secret", () => {
  test("every kind on the list, at any depth and in any letter case", () => {
    const secret = [
      ".env",
      "app/.env.local",
      "/home/me/proj/.ssh/id_rsa",
      ".ssh/config",
      ".ssh/keys/deploy",
      "id_rsa",
      "keys/id_ed25519_work",
      "id_ecdsa_sk",
      "server.pem",
      "key.pem",
      "letsencrypt/privkey.pem",
      "docker/ca-key.pem",
      "rootCA-key.pem",
      "certs/TLS.KEY",
      "bundle.p12",
      "bundle.pfx",
      ".netrc",
      "py/.pypirc",
      ".git-credentials",
      ".aws/credentials",
      ".aws/config",
      ".config/gcloud/application_default_credentials.json",
      ".azure/msal_token_cache.json",
      ".kube/config",
      ".docker/config.json",
      ".gnupg/private-keys-v1.d/abc.key",
      ".gnupg/pubring.kbx",
      ".SSH/ID_RSA",
      // A long s opens .ssh on macOS.
      ".\u017Fsh/known_hosts",
    ];
    for (const path of secret) expect([path, isSecretFile(path)]).toEqual([path, true]);
  });

  test("public halves, templates, CA bundles and look-alike names stay readable", () => {
    const readable = [
      ".env.example",
      ".ENV.Template",
      "id_rsa.pub",
      "keys/id_ed25519_work.pub",
      "id_test.go",
      "id_map.json",
      "/private/etc/ssl/cert.pem",
      ".venv/lib/python3.12/site-packages/certifi/cacert.pem",
      "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
      "certs/corp-ca.pem",
      "docker/ca.pem",
      "docker/cert.pem",
      "rootCA.pem",
      "letsencrypt/fullchain.pem",
      ".venv/lib/python3.12/site-packages/grpc/_cython/_credentials/roots.pem",
      "/usr/lib/ruby/3.3.0/rubygems/ssl_certs/rubygems.org/GlobalSignRootCA_R3.pem",
      "gems/bundler-2.1.4/lib/bundler/ssl_certs/index.rubygems.org/AddTrustExternalCARoot.pem",
      "keynote.key.txt",
      // npm quietly ignores a project .npmrc it can't read; ~/.npmrc, where
      // tokens live, is in the home folder, which commands can't read.
      ".npmrc",
      "aws/credentials",
      ".kube/cache/config.json",
      "docs/ssh.md",
      "README.md",
    ];
    for (const path of readable) expect([path, isSecretFile(path)]).toEqual([path, false]);
  });

  test("only the listed folders are secret as a whole", () => {
    for (const path of [".ssh", "/w/.gnupg", ".azure", ".config/gcloud"]) expect([path, isSecretFolder(path)]).toEqual([path, true]);
    for (const path of [".env", ".aws", ".config", "keys"]) expect([path, isSecretFolder(path)]).toEqual([path, false]);
  });

  test("search gets one exclude per entry, anchored names at any depth", () => {
    expect(SECRET_RG_EXCLUDES).toContain("--iglob=!.ssh");
    expect(SECRET_RG_EXCLUDES).toContain("--iglob=!*.pem");
    expect(SECRET_RG_EXCLUDES).toContain("--iglob=!**/.aws/credentials");
    expect(SECRET_RG_EXCLUDES).toContain("--iglob=!**/.config/gcloud");
  });
});

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-secretfiles-")));
const home = join(base, "home");
const ws = join(base, "ws");
const savedHome = process.env.HOME;
let tmp = "";
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
// SECURITY.md L-1: bwrap can't match names, so on Linux only the secret files
// at the top of the workspace, or on the list by a path from it, are hidden.
const onlyTop = sandboxAvailable() === "bwrap";
const TOP = ["id_rsa", "server.pem", "tls.key", "cert.p12", ".netrc", ".git-credentials", ".ssh/config", ".ssh/id_ed25519", ".aws/credentials", ".kube/config", ".docker/config.json", ".gnupg/secring.gpg"];
const DEEP = ["deploy/prod.pem", "deploy/.ssh/id_rsa"];
// certifi's, and those toolchains read at run time: grpcio's default roots and RubyGems' pinned CAs.
const CA_BUNDLES = ["certifi/cacert.pem", "grpc/_cython/_credentials/roots.pem", "rubygems/ssl_certs/rubygems.org/GlobalSignRootCA_R3.pem"];

beforeAll(() => {
  mkdirSync(home);
  for (const path of [...TOP, ...DEEP]) {
    mkdirSync(join(ws, dirname(path)), { recursive: true });
    writeFileSync(join(ws, path), `SECRET in ${path}\n`);
  }
  writeFileSync(join(ws, "id_rsa.pub"), "PUBLIC KEY\n");
  writeFileSync(join(ws, ".npmrc"), "registry=https://registry.example.invalid/\n");
  for (const path of CA_BUNDLES) {
    mkdirSync(join(ws, dirname(path)), { recursive: true });
    writeFileSync(join(ws, path), "CA BUNDLE\n");
  }
  process.env.HOME = home;
  tmp = threadTempDir(`t-secretfiles-${process.pid}`);
});

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

function runIn(command: string, readEnvFiles = false): Promise<string> {
  const policy = defaultPolicy(ws, tmp, false, readEnvFiles);
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
  const child = sandboxedSpawn(["/bin/sh", "-c", command], policy, { cwd: ws, env });
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.once("close", () => resolve(output)));
}

// bwrap asks before every command and checks before every run, while a build
// or a watcher may be making and removing files at the top of the workspace.
test("finding the secret files at the top never fails on a file that vanished", async () => {
  const folder = join(base, "churn");
  mkdirSync(folder);
  writeFileSync(join(folder, "server.pem"), "SECRET\n");
  // A file where a listed path expects a folder (.kube/config).
  writeFileSync(join(folder, ".kube"), "");
  const churn = Bun.spawn(["/bin/sh", "-c", "while true; do for i in 1 2 3 4 5 6 7 8; do : > tmp$i.o; : > tmp$i.key; done; rm -f tmp*; done"], { cwd: folder });
  try {
    for (let i = 0; i < 400; i++) expect(secretsAtTop(folder).files).toContain(join(folder, "server.pem"));
  } finally {
    churn.kill();
    await churn.exited;
  }
});

describe.skipIf(noSandbox)("sandboxed commands and secret files", () => {
  test("a key or credentials file can't be read", async () => {
    const paths = onlyTop ? TOP : [...TOP, ...DEEP];
    for (const path of paths) expect([path, await runIn(`cat ${path}`)]).not.toEqual([path, expect.stringContaining("SECRET")]);
  });

  test("a public key, CA bundles and the project's .npmrc stay readable", async () => {
    expect(await runIn(`cat id_rsa.pub ${CA_BUNDLES.join(" ")}`)).toBe(`PUBLIC KEY\n${"CA BUNDLE\n".repeat(CA_BUNDLES.length)}`);
    expect(await runIn("cat .npmrc")).toBe("registry=https://registry.example.invalid/\n");
  });

  test("renaming one, or the folder above one, doesn't carry it out", async () => {
    const output = await runIn("mv .aws aws2; mv server.pem moved; mv .ssh ssh2; cat aws2/credentials moved ssh2/config .aws/credentials");
    expect(output).not.toContain("SECRET");
  });

  // Packages ship test keys, and test suites (desk's own) write a fake
  // ~/.ssh in their temp folder: removing either must work as it always did.
  test.skipIf(onlyTop)("a key deeper down can be removed, and the thread's temp folder is the command's own", async () => {
    const fixture = "node_modules/agent-base/test/ssl-cert-snakeoil.key";
    mkdirSync(join(ws, dirname(fixture)), { recursive: true });
    writeFileSync(join(ws, fixture), "SECRET in a package\n");
    expect(await runIn("rm -rf node_modules && echo removed")).toBe("removed\n");
    const inTemp = 'mkdir -p "$TMPDIR/fake/.ssh" && echo FIXTURE > "$TMPDIR/fake/.ssh/config" && echo KEY > "$TMPDIR/fake/test.key"';
    expect(await runIn(`${inTemp} && cat "$TMPDIR/fake/.ssh/config" "$TMPDIR/fake/test.key" && rm -rf "$TMPDIR/fake" && echo removed`)).toBe("FIXTURE\nKEY\nremoved\n");
  });

  // clonefile(2) on a folder copies the files inside under a name no rule
  // matches. Only macOS has it; cp -c and ditto --clone are refused already.
  test.skipIf(onlyTop)("cloning the folder above one doesn't carry it out", async () => {
    const clone = (from: string, to: string) => `/usr/bin/python3 -I -c 'import ctypes; ctypes.CDLL(None).clonefile(b"${from}", b"${to}", 0)'`;
    const output = await runIn(`${clone(".aws", "awsclone")}; ${clone(".ssh", "sshclone")}; cat awsclone/credentials sshclone/config`);
    expect(output).not.toContain("SECRET");
    expect(await runIn(`${clone("id_rsa.pub", "pubclone")}; cat pubclone`)).toContain("PUBLIC KEY\n");
  });

  test("the owner's switch makes this workspace's readable", async () => {
    const paths = onlyTop ? TOP : [...TOP, ...DEEP];
    const output = await runIn(paths.map((path) => `cat ${path}`).join("; "), true);
    for (const path of paths) expect(output).toContain(`SECRET in ${path}`);
  });
});

// Principle 6: the owner can loosen any guard rail. A folder they open on
// purpose keeps its credentials readable; .env files stay hidden as before.
describe.skipIf(noSandbox || onlyTop)("folders the owner opened", () => {
  const output = (policy: SandboxPolicy, command: string) => {
    const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
    const child = sandboxedSpawn(["/bin/sh", "-c", command], policy, { cwd: ws, env });
    let text = "";
    child.stdout!.on("data", (chunk) => (text += chunk));
    child.stderr!.on("data", (chunk) => (text += chunk));
    return new Promise<string>((resolve) => child.once("close", () => resolve(text)));
  };
  const write = (path: string) => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), `SECRET in ~/${path}\n`);
  };

  test("a local connector's readable list keeps its credentials readable", async () => {
    write(".aws/credentials");
    write(".ssh/id_rsa");
    const id = `t${process.pid}-granted`;
    try {
      const policy = localPolicy(id, "/bin/cat", { readable: ["~/.aws", "~/.ssh"] });
      const text = await output(policy, `cat ${join(home, ".aws/credentials")} ${join(home, ".ssh/id_rsa")}`);
      expect(text).toContain("SECRET in ~/.aws/credentials");
      expect(text).toContain("SECRET in ~/.ssh/id_rsa");
    } finally {
      rmSync(threadTempDir(`connector-${id}`), { recursive: true, force: true });
    }
  });

  test("DESK_READABLE does the same for commands, but not for a .env file", async () => {
    write("kube-proj/.kube/config");
    write("kube-proj/.env");
    const saved = config.readable;
    config.readable = [join(home, "kube-proj")];
    try {
      const text = await output(defaultPolicy(ws, tmp, false), `cat ${join(home, "kube-proj/.kube/config")} ${join(home, "kube-proj/.env")}`);
      expect(text).toContain("SECRET in ~/kube-proj/.kube/config");
      expect(text).not.toContain("SECRET in ~/kube-proj/.env");
    } finally {
      config.readable = saved;
    }
  });
});

describe.skipIf(noSandbox)("a quality check and secret files", () => {
  test("a check can't read the workspace's top-level secret files or folders", async () => {
    const runTmp = threadTempDir(`t-secretcheck-${process.pid}`);
    const cacheDir = threadTempDir(`t-secretcache-${process.pid}`);
    try {
      const policy = checkPolicy(ws, runTmp, cacheDir);
      const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: runTmp };
      const command = TOP.map((path) => `cat ${join(ws, path)}`).join("; ");
      const child = sandboxedSpawn(["/bin/sh", "-c", command], policy, { cwd: runTmp, env });
      let output = "";
      child.stdout!.on("data", (chunk) => (output += chunk));
      child.stderr!.on("data", (chunk) => (output += chunk));
      await new Promise((resolve) => child.once("close", resolve));
      expect(output).not.toContain("SECRET");
    } finally {
      rmSync(runTmp, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
