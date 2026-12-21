// A scripted ACP agent for tests: `bun test/agents/fake-agent.ts` speaks ACP v1 on
// stdio. FAKE_ACP_SCRIPT names a JSON file saying what to do on each prompt;
// FAKE_ACP_LOG names a file that gets every message received, one JSON per line.
// See test/agents/scripts/hello.json for the shape.
import { appendFileSync, readFileSync } from "node:fs";
import { AcpError, createAcpClient } from "../../src/agents/acp/client.ts";

type Step = Record<string, any>;
type Script = {
  protocolVersion?: unknown;
  authStatus?: string; // answers auth/status; left out, the method is unknown
  capabilities?: { loadSession?: boolean; resume?: boolean };
  savedSessions?: Record<string, object[]>; // session id to the updates session/load replays
  cancelDelayMs?: number; // how slowly a cancelled prompt answers
  ignoreCancel?: boolean; // a cancel cuts a sleep short, but the prompt ends as scripted
  newSessionError?: { code: number; message: string };
  sessionId?: string; // what session/new answers; left out, fake-session-N
  hangOn?: string; // a method the agent never answers
  configOptions?: object[]; // what session/new, load and resume report
  refuseConfig?: string; // a config option id set_config_option refuses
  optionsAfter?: Record<string, object[]>; // "configId=value" to the configOptions set_config_option answers
  prompts?: { steps: Step[]; stopReason?: string }[]; // the Nth prompt runs the Nth; the last repeats
};

const script: Script = JSON.parse(readFileSync(process.env.FAKE_ACP_SCRIPT ?? "", "utf8"));
const logPath = process.env.FAKE_ACP_LOG;
let sessions = 0;
let prompts = 0;
let cancelAsked = false;
const cancelWaiters: (() => void)[] = [];
const untilCancel = () => new Promise<void>((resolve) => (cancelAsked ? resolve() : cancelWaiters.push(resolve)));

function logged(method: string, params: unknown): void {
  if (logPath) appendFileSync(logPath, `${JSON.stringify({ method, params })}\n`);
}

const requests: Record<string, (params: any) => unknown> = {
  initialize: () => ({
    protocolVersion: script.protocolVersion ?? 1,
    agentCapabilities: {
      loadSession: script.capabilities?.loadSession ?? false,
      promptCapabilities: {},
      sessionCapabilities: script.capabilities?.resume ? { resume: {} } : {},
    },
    authMethods: [],
    agentInfo: { name: "fake-agent", version: "1.0.0" },
  }),
  "auth/status": () => {
    if (!script.authStatus) throw new AcpError(-32601, "Method not found");
    return { status: script.authStatus };
  },
  "session/new": () => {
    if (script.newSessionError) throw new AcpError(script.newSessionError.code, script.newSessionError.message);
    return { sessionId: script.sessionId ?? `fake-session-${++sessions}`, configOptions: script.configOptions };
  },
  "session/load": (params) => {
    const replay = script.savedSessions?.[params.sessionId];
    if (!replay) throw new AcpError(-32602, "Session not found");
    for (const update of replay) client.notify("session/update", { sessionId: params.sessionId, update });
    return script.configOptions ? { configOptions: script.configOptions } : null;
  },
  "session/resume": (params) => {
    if (!script.savedSessions?.[params.sessionId]) throw new AcpError(-32602, "Session not found");
    return {};
  },
  "session/set_mode": () => ({}),
  "session/set_config_option": (params) => {
    if (params.configId === script.refuseConfig) throw new AcpError(-32602, "Invalid value");
    const after = script.optionsAfter?.[`${params.configId}=${params.value}`];
    return after ? { configOptions: after } : {};
  },
  "session/prompt": async (params) => runPrompt(params.sessionId),
};

const client = createAcpClient({
  input: Bun.stdin.stream(),
  output: { write: (text) => process.stdout.write(text) },
  requests: Object.fromEntries(
    Object.entries(requests).map(([method, handler]) => [method, (params: unknown) => {
      logged(method, params);
      return method === script.hangOn ? new Promise(() => {}) : handler(params);
    }]),
  ),
  onNotification: (method, params) => {
    logged(method, params);
    if (method !== "session/cancel") return;
    cancelAsked = true;
    for (const wake of cancelWaiters.splice(0)) wake();
  },
});

async function runPrompt(sessionId: string): Promise<unknown> {
  const all = script.prompts ?? [{ steps: [{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } }] }];
  const prompt = all[Math.min(prompts++, all.length - 1)]!;
  cancelAsked = false;
  for (const step of prompt.steps) {
    await runStep(sessionId, step);
    if (!cancelAsked || script.ignoreCancel) continue;
    await Bun.sleep(script.cancelDelayMs ?? 0);
    return { stopReason: "cancelled" };
  }
  return { stopReason: prompt.stopReason ?? "end_turn" };
}

async function runStep(sessionId: string, step: Step): Promise<void> {
  if (step.update) client.notify("session/update", { sessionId, update: step.update });
  if (step.raw !== undefined) process.stdout.write(`${step.raw}\n`);
  if (step.stderr !== undefined) process.stderr.write(`${step.stderr}\n`);
  if (step.sleep) await Promise.race([Bun.sleep(step.sleep), untilCancel()]);
  if (step.wait === "cancel") await untilCancel();
  if (step.permission) {
    // A client that answers "cancelled" is stopping the turn; the loop above ends it.
    const asking = client.request("session/request_permission", { sessionId, ...step.permission }).then((answer) => logged("permission.answer", answer));
    // noWait: an agent that gives up on its question and goes on without the answer.
    if (step.noWait) asking.catch(() => {});
    else await asking;
  }
  if (step.error) throw new AcpError(step.error.code, step.error.message);
  if (step.crash !== undefined) process.exit(step.crash);
}

await client.closed;
