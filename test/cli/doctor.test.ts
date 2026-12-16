import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "../../src/cli/args.ts";
import { checkBun, checkCredentials, checkDataFolder, checkDiskSpace, checkGit, checkModel, checkPort, checkRipgrep, checkSandbox, formatCheck } from "../../src/cli/doctor.ts";
import { config } from "../../src/config.ts";
import { linkSocketPath, serveLinkSocket } from "../../src/http/link.ts";
import { createConnection } from "../../src/llm/connection.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import type { Llm } from "../../src/types.ts";
import { fakeApi, GOOD_KEY, useFakeHome } from "../llm/fake-api.ts";
import { freePort, runDesk, tempHome } from "./run.ts";

const { base, env } = tempHome();
const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = env.HOME;
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

test("the sandbox check runs a real command that can't read a hidden file", async () => {
  if (!sandboxAvailable()) return;
  expect(await checkSandbox()).toEqual({ name: "sandbox", ok: true, detail: `${sandboxAvailable()} confined a test command` });
});

test("the sandbox check fails when desk runs commands unsandboxed", async () => {
  config.unsandboxed = true;
  try {
    const check = await checkSandbox();
    expect(check.ok).toBe(false);
    expect(formatCheck(check)).toBe("FAIL  sandbox: off, because DESK_UNSANDBOXED=1 is set. To fix: start desk without DESK_UNSANDBOXED.");
  } finally {
    config.unsandboxed = false;
  }
});

test("the model check lists models, and says why and how to fix it when that fails", async () => {
  const ok = await checkModel(createFakeLlm([]));
  expect(ok.ok).toBe(true);
  expect(ok.detail).toContain("the credentials work");
  expect((await checkModel(null)).detail).toBe("DESK_LLM=fake, so replies are canned");

  const refused: Llm = { listModels: () => Promise.reject(new Error("invalid x-api-key")), stream: () => Promise.reject() };
  const failed = await checkModel(refused);
  expect(failed.ok).toBe(false);
  expect(failed.detail).toBe("listing models failed: invalid x-api-key");
  expect(failed.fix).toContain("ANTHROPIC_API_KEY");

  const hung: Llm = { listModels: () => new Promise(() => {}), stream: () => Promise.reject() };
  expect((await checkModel(hung, 10)).detail).toBe("listing models failed: no answer in 0.01 s");
});

test("the model check tries credentials in desk's order, so a key saved from the browser counts", async () => {
  const fake = useFakeHome();
  try {
    const api = fakeApi();
    const connection = () => createConnection({ home: fake.home, env: {}, forceFake: false, fetch: api.fetch });
    const none = await checkCredentials(connection());
    expect(none.ok).toBe(false);
    expect(none.detail).toStartWith("no credentials work: the ant profile: ");
    expect(none.fix).toContain("connect a model in the browser");

    writeFileSync(join(fake.home, "credentials.json"), JSON.stringify({ anthropic: { apiKey: GOOD_KEY } }));
    expect(await checkCredentials(connection())).toEqual({ name: "model", ok: true, detail: "the credentials work (1 models)" });
  } finally {
    fake.restore();
  }
});

test("bun's version is checked, and a missing rg or git says how to install it", () => {
  expect(formatCheck(checkBun())).toBe(`ok    bun: ${process.versions.bun}`);
  expect(formatCheck(checkBun("/$bunfs/root"))).toBe(`ok    bun: built in (${process.versions.bun})`);
  const empty = join(base, "empty-bin");
  mkdirSync(empty);
  expect(formatCheck(checkRipgrep(empty))).toContain("rg isn't on PATH, so search uses a slower scan. To fix: install ripgrep");
  expect(formatCheck(checkGit(empty))).toContain(`git isn't in ${empty}, so checkpoints and rewind fail. To fix: install git`);
  expect(checkGit().ok).toBe(true);
});

test("the port check passes a free port or this DESK_HOME's desk, and fails anything else", async () => {
  const port = freePort();
  const home = join(base, "port-home");
  mkdirSync(home);
  expect((await checkPort(port, home)).detail).toBe(`${port} is free`);
  const desk = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("Unauthorized", { status: 401 }) });
  expect(formatCheck(await checkPort(port, home))).toBe(
    `FAIL  port: another desk (data in a different folder) is serving ${port}. To fix: pick another port with --port.`,
  );
  const socket = serveLinkSocket(linkSocketPath(home), () => "link");
  expect(await checkPort(port, home)).toMatchObject({ ok: true, detail: `desk is already running on ${port}` });
  socket.stop(true);
  desk.stop(true);
  const other = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("hello") });
  expect(await checkPort(port, home)).toMatchObject({ ok: false, detail: `${port} is in use by another program` });
  other.stop(true);
});

test("the data folder must be readable only by its owner", () => {
  const home = join(base, "data");
  expect(checkDataFolder(home).ok).toBe(true);
  mkdirSync(home, { mode: 0o700 });
  expect(checkDataFolder(home).detail).toBe(`${home} is readable only by you`);
  chmodSync(home, 0o755);
  expect(formatCheck(checkDataFolder(home))).toBe(`FAIL  data folder: ${home} can be read by other users. To fix: run \`chmod 700 ${home}\`.`);
});

test("the disk check reports free space and fails below the minimum", () => {
  const missing = join(base, "not-yet", "home");
  expect(checkDiskSpace(missing)).toMatchObject({ ok: true, detail: expect.stringMatching(/^\d+\.\d GB free for /) });
  expect(checkDiskSpace(missing, 1e12)).toMatchObject({ ok: false, fix: "free up space; desk wants at least 1000000000000 GB." });
});

test("desk doctor prints one line per check and fails if any check fails", () => {
  expect(parseArgs(["doctor", "--port", "5000"])).toEqual({ action: "doctor", port: 5000 });
  expect(parseArgs(["doctor", "link"])).toBe("give one command at a time, not both doctor and link");
  const run = runDesk(["doctor", "--port", String(freePort())], env);
  const lines = run.stdout.trim().split("\n");
  const names = lines.map((line) => line.slice(6).split(":")[0]);
  expect(names).toEqual(["sandbox", "model", "port", "data folder", "bun", "ripgrep", "git", "disk space"]);
  const allOk = lines.every((line) => line.startsWith("ok  "));
  expect(run.code).toBe(allOk ? 0 : 1);
}, 20_000);
