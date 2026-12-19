import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentProfile } from "../../src/agents/profile.ts";
import { startAgentProcess } from "../../src/agents/process.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

// The fake agent runs as a real child inside desk's sandbox, so its script and
// log live in the chat's folder: the sandbox hides the rest of the temp folder.
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-agent-process-")));
const home = join(base, "home");
const ws = join(home, "ws");
const savedHome = process.env.HOME;
const found = { program: process.execPath, folders: [dirname(process.execPath)] };
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
let runs = 0;

beforeAll(() => {
  mkdirSync(ws, { recursive: true });
  process.env.HOME = home;
});

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

function start(script: object, logPath = join(ws, `log-${++runs}.jsonl`), agentFile = join(import.meta.dir, "fake-agent.ts")) {
  const scriptPath = join(ws, `script-${runs}.json`);
  writeFileSync(scriptPath, JSON.stringify(script));
  const profile: AgentProfile = {
    id: "fake",
    name: "Fake agent",
    program: ["bun"],
    argv: (program) => [program.program, agentFile],
    env: () => ({ FAKE_ACP_SCRIPT: scriptPath, FAKE_ACP_LOG: logPath }),
    readable: [],
    writable: [],
    commandOf: () => undefined,
    version: (program) => [program.program, "--version"],
    status: (program) => [program.program, "status"],
    signIn: "Run `fake login` in a terminal.",
  };
  const agent = startAgentProcess(profile, found, { thread: `t-process-${process.pid}-${runs}`, workspace: ws }, {});
  return { agent, logPath };
}

const crash = (stderr: string) => ({
  prompts: [{ steps: [{ stderr }, { crash: 1 }] }],
});

describe.skipIf(noSandbox)("an agent process", () => {
  test("speaks ACP over its piped stdin and stdout, inside the sandbox", async () => {
    const { agent, logPath } = start({});
    const answer = (await agent.client.request("initialize", { protocolVersion: 1 })) as { protocolVersion: number };
    expect(answer.protocolVersion).toBe(1);
    expect(readFileSync(logPath, "utf8")).toContain('"method":"initialize"');
    agent.stop();
    await agent.exited;
  });

  test("is fenced by the sandbox: it can't write in home outside its folders", async () => {
    const outside = join(home, "outside-log.jsonl");
    const { agent } = start({}, outside);
    await expect(agent.client.request("initialize", { protocolVersion: 1 })).rejects.toThrow(); // EPERM under seatbelt, ENOENT or EROFS under bwrap
    agent.stop();
    await agent.exited;
    expect(existsSync(outside)).toBe(false);
  });

  test("a crash says why, from the last line of stderr, and fails what was open", async () => {
    const { agent } = start(crash("starting\npanic: the model service is down"));
    const prompt = agent.client.request("session/prompt", { sessionId: "s", prompt: [] });
    await expect(prompt).rejects.toThrow("the agent exited");
    expect(await agent.exited).toBe("Fake agent exited (code 1): panic: the model service is down");
  });

  test("a crash ends what was open even while a child the agent detached holds its pipes", async () => {
    const pidPath = join(ws, `holder-${runs + 1}.pid`);
    const wrapper = join(ws, `holder-${runs + 1}.ts`);
    writeFileSync(wrapper, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
holder.on("error", () => {});
holder.unref();
writeFileSync(${JSON.stringify(pidPath)}, String(holder.pid));
await import(${JSON.stringify(join(import.meta.dir, "fake-agent.ts"))});`);
    const { agent } = start(crash("panic: down"), undefined, wrapper);
    try {
      const prompt = agent.client.request("session/prompt", { sessionId: "s", prompt: [] });
      await expect(prompt).rejects.toThrow("the agent exited");
      expect(await agent.exited).toBe("Fake agent exited (code 1): panic: down");
    } finally {
      // On Linux the pid is from the sandbox's own pid namespace, so it names
      // some other process out here; the namespace ends with the agent and
      // takes the child with it. Only macOS needs the child killed by hand.
      if (process.platform === "darwin" && existsSync(pidPath)) process.kill(Number(readFileSync(pidPath, "utf8")));
    }
  });

  test("an agent flooding its stdout can't stall desk's timers", async () => {
    const flood = join(ws, "flood.ts");
    writeFileSync(flood, `const line = '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"other","update":{}}}\\n';
const until = Date.now() + 1500;
while (Date.now() < until) if (!process.stdout.write(line.repeat(2000))) await new Promise((r) => process.stdout.once("drain", r));
process.exit(0);`);
    let lastTick = Date.now();
    let longestGap = 0;
    const ticker = setInterval(() => {
      longestGap = Math.max(longestGap, Date.now() - lastTick);
      lastTick = Date.now();
    }, 20);
    const { agent } = start({}, undefined, flood);
    await agent.exited;
    clearInterval(ticker);
    expect(longestGap).toBeLessThan(500);
  });

  test("an agent that floods requests and never reads desk's answers is stopped", async () => {
    const flood = join(ws, "unread.ts");
    writeFileSync(flood, `let id = 0;
const requests = () => Array.from({ length: 2000 }, () => '{"jsonrpc":"2.0","id":' + ++id + ',"method":"x/flood"}\\n').join("");
const until = Date.now() + 8000;
while (Date.now() < until) if (!process.stdout.write(requests())) await new Promise((r) => process.stdout.once("drain", r));
process.exit(0);`);
    const { agent } = start({}, undefined, flood);
    expect(await agent.exited).toBe("Fake agent exited (signal SIGKILL)"); // it exits by itself after 8 s
  });

  test("keeps only the last 4 KB of stderr", async () => {
    const { agent } = start(crash(`${"x".repeat(10_000)}\nthe end`));
    agent.client.request("session/prompt", { sessionId: "s", prompt: [] }).catch(() => {});
    expect(await agent.exited).toBe("Fake agent exited (code 1): the end");
    expect(agent.stderrTail().length).toBeLessThanOrEqual(4096);
    expect(agent.stderrTail()).toEndWith("the end\n");
  });

  test("stop kills the program", async () => {
    const { agent } = start({});
    agent.stop();
    expect(await agent.exited).toBe("Fake agent exited (signal SIGKILL)");
    await agent.client.closed;
  });
});
