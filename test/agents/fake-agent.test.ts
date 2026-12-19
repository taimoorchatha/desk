// The fake agent as a real child process, driven through the real client.
import { afterEach, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { startFake } from "./fake-start.ts";

const started: ReturnType<typeof startFake>[] = [];
function fake(script: object | string, options = {}) {
  const one = startFake(script, options);
  started.push(one);
  return one;
}
afterEach(() => {
  for (const one of started.splice(0)) one.child.kill();
});

const chunk = (text: string) => ({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });

test("it answers initialize, and the script's version and sign-in state", async () => {
  const one = fake({ protocolVersion: 2, authStatus: "unauthenticated" });
  expect(await one.client.request("initialize", { protocolVersion: 1 })).toMatchObject({ protocolVersion: 2, agentInfo: { name: "fake-agent" } });
  expect(await one.client.request("auth/status")).toEqual({ status: "unauthenticated" });
});

test("without authStatus, auth/status is an unknown method", async () => {
  const one = fake({});
  expect(await one.client.request("auth/status").catch((e) => e.code)).toBe(-32601);
});

test("session/new gives numbered sessions, or the script's error", async () => {
  const one = fake({});
  expect(await one.client.request("session/new", { cwd: "/w" })).toEqual({ sessionId: "fake-session-1" });
  const broken = fake({ newSessionError: { code: -32000, message: "Authentication required" } });
  expect(await broken.client.request("session/new").catch((e) => e.code)).toBe(-32000);
});

test("a prompt streams the script's updates, then ends with its stop reason", async () => {
  const updates: unknown[] = [];
  const one = fake(join(import.meta.dir, "scripts/hello.json"), { onNotification: (_method: string, params: any) => updates.push(params.update.sessionUpdate) });
  const answer = await one.client.request("session/prompt", { sessionId: "s", prompt: [{ type: "text", text: "go" }] });
  await Bun.sleep(20);
  expect(answer).toEqual({ stopReason: "end_turn" });
  expect(updates).toEqual(["agent_message_chunk", "agent_message_chunk", "tool_call", "tool_call_update", "agent_message_chunk"]);
});

test("each prompt runs the next script entry, and the last one repeats", async () => {
  const one = fake({ prompts: [{ steps: [], stopReason: "refusal" }, { steps: [chunk("x")], stopReason: "max_tokens" }] });
  const reasons = [];
  for (let n = 0; n < 3; n++) reasons.push(((await one.client.request("session/prompt", { sessionId: "s" })) as any).stopReason);
  expect(reasons).toEqual(["refusal", "max_tokens", "max_tokens"]);
});

test("it logs every message it receives, and nothing else", async () => {
  const one = fake({});
  await one.client.request("initialize", { protocolVersion: 1 });
  one.client.notify("session/cancel", { sessionId: "s" });
  await one.client.request("session/new", { cwd: "/w" });
  expect(one.received()).toEqual([
    { method: "initialize", params: { protocolVersion: 1 } },
    { method: "session/cancel", params: { sessionId: "s" } },
    { method: "session/new", params: { cwd: "/w" } },
  ]);
});

test("a script can print non-JSON, answer with an error, and crash with a stderr line", async () => {
  const one = fake({ prompts: [{ steps: [{ raw: "Kiro log line" }, { error: { code: -32603, message: "model overloaded" } }] }, { steps: [{ stderr: "panic: out of memory" }, { crash: 3 }] }] });
  expect(await one.client.request("session/prompt", { sessionId: "s" }).catch((e) => e.message)).toBe("model overloaded");
  expect(one.client.noise()).toEqual(["Kiro log line"]);
  expect(await one.client.request("session/prompt", { sessionId: "s" }).catch((e) => e.message)).toBe("the agent exited");
  expect(await one.child.exited).toBe(3);
  expect(await one.stderr()).toBe("panic: out of memory\n");
});

const ask = { toolCall: { toolCallId: "c1", title: "Run ls" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] };

test("a permission step asks through the client and logs the answer it got", async () => {
  const answer = { outcome: { outcome: "selected", optionId: "yes" } };
  const seen: unknown[] = [];
  const requests = { "session/request_permission": async (params: unknown) => (seen.push(params), answer) };
  const one = fake({ prompts: [{ steps: [{ permission: ask }] }] }, { requests });
  expect(await one.client.request("session/prompt", { sessionId: "s" })).toEqual({ stopReason: "end_turn" });
  expect(seen).toEqual([{ sessionId: "s", ...ask }]);
  expect(one.received().at(-1)).toEqual({ method: "permission.answer", params: answer });
});

test("session/cancel ends the prompt as cancelled, even while it waits or sleeps, after the script's delay", async () => {
  for (const hang of [{ wait: "cancel" }, { sleep: 60_000 }]) {
    const one = fake({ cancelDelayMs: 100, prompts: [{ steps: [chunk("a"), hang, chunk("never")] }] });
    const prompt = one.client.request("session/prompt", { sessionId: "s" });
    await Bun.sleep(100);
    const sentAt = Date.now();
    one.client.notify("session/cancel", { sessionId: "s" });
    expect(await prompt).toEqual({ stopReason: "cancelled" });
    expect(Date.now() - sentAt).toBeGreaterThanOrEqual(90);
  }
});

test("a saved session replays on session/load; an unknown one is refused; resume only when advertised", async () => {
  const replayed: string[] = [];
  const saved = { "s-old": [{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } }, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } }] };
  const one = fake({ capabilities: { loadSession: true, resume: true }, savedSessions: saved }, { onNotification: (_m: string, p: any) => replayed.push(p.update.sessionUpdate) });
  const init: any = await one.client.request("initialize", { protocolVersion: 1 });
  expect([init.agentCapabilities.loadSession, init.agentCapabilities.sessionCapabilities]).toEqual([true, { resume: {} }]);
  expect(await one.client.request("session/load", { sessionId: "s-old", cwd: "/w" })).toBeNull();
  expect(replayed).toEqual(["user_message_chunk", "agent_message_chunk"]);
  expect(await one.client.request("session/resume", { sessionId: "s-old" })).toEqual({});
  expect(await one.client.request("session/load", { sessionId: "nope" }).catch((e) => e.code)).toBe(-32602);
});

test("every shipped script loads, and the permission script's offers include the 'always' options desk must never pick", async () => {
  const dir = join(import.meta.dir, "scripts");
  for (const name of readdirSync(dir)) {
    const one = fake(join(dir, name));
    expect(await one.client.request("initialize", { protocolVersion: 1 })).toMatchObject({ protocolVersion: 1 });
  }
  const offered: any[] = [];
  const requests = { "session/request_permission": async (params: any) => (offered.push(params.options.map((o: any) => o.kind)), { outcome: { outcome: "selected", optionId: "allow" } }) };
  await fake(join(dir, "permission.json"), { requests }).client.request("session/prompt", { sessionId: "s" });
  expect(offered).toEqual([["allow_once", "allow_always", "reject_once"]]);
});
