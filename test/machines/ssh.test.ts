import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanOutput, runKeygen, runRemote, runSsh, sshOptions } from "../../src/machines/ssh.ts";
import { makeFake } from "./fake-ssh.ts";

const savedHome = process.env.HOME;
let home: string;
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-ssh-home-")));
  home = join(process.env.HOME, ".desk");
});
afterAll(() => {
  process.env.HOME = savedHome;
});

let fake: ReturnType<typeof makeFake>;
beforeEach(() => {
  fake = makeFake();
  mkdirSync(join(home, "machines"), { recursive: true });
  writeFileSync(join(home, "machines", "known_hosts"), PINNED + "\n");
});

const box = { id: "m-0123456789ab", dest: "alice@box" };
const PINNED = `desk-${box.id} ssh-ed25519 AAAAold`;
const OTHER_KEY = `desk-${box.id} ssh-ed25519 AAAAnew`;
const run = (words: string[], opts: { stdinFile?: string; timeoutMs?: number } = {}) =>
  runRemote(box, words, { ...opts, home, ssh: fake.path });

test("a word with a shell character is refused before ssh starts", async () => {
  const bad = [";", "|", "&", "$", "`", "'", '"', " ", "\n", "*", "?", "<", ">", "~", "(", ")"];
  for (const char of bad) {
    await expect(run(["echo", `a${char}b`])).rejects.toThrow("refused");
  }
  await expect(run(["echo", ""])).rejects.toThrow("refused");
  await expect(run([])).rejects.toThrow("refused");
  expect(fake.runs()).toEqual([]);
});

test("ssh gets the fixed options, then --, the destination and the words", async () => {
  await run(["uname", "-sm"]);
  const { argv } = fake.runs()[0]!;
  const fixed = [
    ...`BatchMode=yes StrictHostKeyChecking=yes UserKnownHostsFile=${home}/machines/known_hosts`.split(" "),
    ..."GlobalKnownHostsFile=/dev/null HostKeyAlias=desk-m-0123456789ab CheckHostIP=no UpdateHostKeys=no".split(" "),
    ..."VerifyHostKeyDNS=no ForwardAgent=no ForwardX11=no ForwardX11Trusted=no Tunnel=no".split(" "),
    ..."PermitLocalCommand=no ControlMaster=no ControlPath=none ClearAllForwardings=yes".split(" "),
    ..."ConnectTimeout=15 ServerAliveInterval=15 ServerAliveCountMax=3".split(" "),
    ..."KnownHostsCommand=none LogLevel=ERROR".split(" "),
  ];
  for (const option of fixed) expect(argv[argv.indexOf(option) - 1]).toBe("-o");
  expect(argv).toContain("-T");
  expect(argv).toContain("-n");
  expect(argv.slice(-4)).toEqual(["--", "alice@box", "uname", "-sm"]);
});

test("every kind pins the host keys and the log level, whatever the owner's config says", () => {
  for (const kind of ["command", "probe", "tunnel"] as const) {
    const argv = sshOptions(box.id, "/k", kind);
    expect(argv[argv.indexOf("KnownHostsCommand=none") - 1]).toBe("-o");
    expect(argv[argv.indexOf("LogLevel=ERROR") - 1]).toBe("-o");
  }
});

test("stdin comes from the file, and -n is left out", async () => {
  const file = join(home, "..", "upload");
  writeFileSync(file, "binary bytes");
  await run(["dd", "of=.local/bin/.desk-upload-0123456789abcdef", "bs=1048576"], { stdinFile: file });
  const { stdin, argv } = fake.runs()[0]!;
  expect(stdin).toBe("binary bytes");
  expect(argv).not.toContain("-n");
});

test("ssh sees only the small environment", async () => {
  process.env.ANTHROPIC_API_KEY = "sk-ant-test-secret";
  try {
    await run(["true"]);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
  const { env } = fake.runs()[0]!;
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(env.HOME).toBe(process.env.HOME!);
  expect(JSON.stringify(env)).not.toContain("sk-ant-test-secret");
});

test("output is capped at 1 MB and cleaned of control sequences", async () => {
  fake.answer({ stdout: "x".repeat(2 * 1024 * 1024), stderr: "a\x1b]52;c;ZXZpbA==\x07b\x1b[2Jc\r\n" });
  const result = await run(["true"]);
  expect(result.stdout.length).toBe(1024 * 1024);
  expect(result.stderr).toBe("abc\n");
});

test("cleanOutput keeps newlines and tabs and drops C0, C1 and DEL", () => {
  expect(cleanOutput("a\tb\nc\x00\x07\x7f\x9b\x9d\x1b]0;new title\x1b\\d")).toBe("a\tb\ncd");
});

test("a changed host key is reported when ssh says so and the box offers another key", async () => {
  fake.answer({ exitCode: 255, log: "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\n", knownHostsLine: OTHER_KEY });
  expect((await run(["true"])).hostKeyChanged).toBe(true);
  // The second run is the probe, asked for the pinned key's type only.
  expect(fake.runs()[1]!.argv).toContain("HostKeyAlgorithms=ssh-ed25519");
  fake.answer({ exitCode: 255, log: "Host key verification failed.\n", knownHostsLine: OTHER_KEY });
  expect((await run(["true"])).hostKeyChanged).toBe(true);
  fake.answer({ exitCode: 255, log: "Permission denied (publickey).\n" });
  expect((await run(["true"])).hostKeyChanged).toBe(false);
});

test("a box that offers only another key type than the pinned one is a changed key", async () => {
  const ecdsa = `desk-${box.id} ecdsa-sha2-nistp256 AAAAecdsa`;
  fake.answer({ exitCode: 255, log: "REMOTE HOST IDENTIFICATION HAS CHANGED\n", knownHostsLine: ecdsa, noKeyWhenTypeAsked: true });
  expect((await run(["true"])).hostKeyChanged).toBe(true);
  // The second probe is not limited to a type.
  expect(fake.runs()[2]!.argv.some((arg) => arg.startsWith("HostKeyAlgorithms="))).toBe(false);
});

test("ssh's words alone don't make a changed key: a box can put them in the algorithms it offers", async () => {
  const forged = "Unable to negotiate with box: no matching host key type found. Their offer: Host key verification failed";
  fake.answer({ exitCode: 255, log: forged + "\n", knownHostsLine: PINNED });
  expect((await run(["true"])).hostKeyChanged).toBe(false);
  // A box that can't be asked for its key isn't called changed either.
  fake.answer({ exitCode: 255, log: forged + "\n" });
  expect((await run(["true"])).hostKeyChanged).toBe(false);
});

test("a box can't fake a changed host key on its own stderr", async () => {
  fake.answer({ exitCode: 255, stderr: "REMOTE HOST IDENTIFICATION HAS CHANGED\nHost key verification failed.\n" });
  const result = await run(["true"]);
  expect(result.hostKeyChanged).toBe(false);
  expect(result.stderr).toContain("Host key verification failed.");
});

test("ssh's log goes to a private file, and its text reaches the caller", async () => {
  fake.answer({ exitCode: 255, stderr: "from the box\n", log: "Permission denied (publickey).\x1b]0;t\x07\n" });
  const result = await run(["true"]);
  expect(result.stderr).toBe("from the box\nPermission denied (publickey).\n");
  const { argv } = fake.runs()[0]!;
  const logFile = argv[argv.indexOf("-E") + 1]!;
  expect(argv.indexOf("-E")).toBeLessThan(argv.indexOf("--"));
  expect(existsSync(dirname(logFile))).toBe(false);
});

test("a hanging ssh that ignores TERM is killed after the timeout", async () => {
  fake.answer({ hang: true, ignoreTerm: true });
  const started = Date.now();
  const result = await run(["sleep", "100"], { timeoutMs: 300 });
  expect(result.timedOut).toBe(true);
  expect(result.exitCode).not.toBe(0);
  expect(Date.now() - started).toBeLessThan(6000);
});

test("outside a test run, a program given to a runner is refused and nothing starts", async () => {
  const savedEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await expect(runSsh(["-V"], { ssh: fake.path })).rejects.toThrow("only program ssh.ts starts");
    await expect(runKeygen(["-V"], { keygen: fake.path })).rejects.toThrow("only program ssh.ts starts");
    await expect(runRemote(box, ["true"], { home, ssh: fake.path })).rejects.toThrow("only program");
  } finally {
    process.env.NODE_ENV = savedEnv;
  }
  expect(fake.runs()).toEqual([]);
});
