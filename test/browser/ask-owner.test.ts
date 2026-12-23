// browser_type with askOwner (GitHub issue #109): the agent asks the owner to
// take over its browser, waits until they hand it back, and learns only where
// they left it. Against a fake session manager.
import { expect, test } from "bun:test";
import type { BrowserChat, CallResult, Sessions } from "../../src/browser/sessions.ts";
import { createBrowserTools } from "../../src/browser/tools.ts";
import type { OwnerAsk, ToolCtx, ToolDef } from "../../src/types.ts";

const NOTE = "The owner used the browser: now on https://example.com/account";

function fakeSessions(owner: { open: boolean; takes: boolean }) {
  const sent: { chat: BrowserChat; op: string; args: object }[] = [];
  let owns = false;
  const sessions: Sessions = {
    call: async (chat, op, args): Promise<CallResult> => {
      sent.push({ chat, op, args });
      const result = { tabs: [], current: "t1", tab: { id: "t1", of: 1, url: "https://example.com/account?code=OAUTH-CODE-123#access_token=TOKEN-456", title: "Account" } };
      return { ok: true, result, note: owns ? NOTE : undefined };
    },
    close: async () => {},
    closeAll: async () => {},
    hostPid: () => (owner.open ? 1234 : undefined),
    hasNetwork: () => false,
    watch: () => {},
    takeOver: async () => undefined,
    handBack: async () => undefined,
    input: async () => ({ ok: false, error: "not in this test" }),
    ownerHas: () => owns,
    waitForOwner: async () => undefined,
    hold: () => () => {},
  };
  return { sessions, sent, take: () => (owns = owner.takes) };
}

function typeTool(sessions: Sessions): ToolDef {
  return createBrowserTools({ sessions: () => sessions, localPorts: () => [] }).find((tool) => tool.name === "browser_type")!;
}

function ctxWith(answer: (ask: OwnerAsk) => boolean, extra: Partial<ToolCtx> = {}) {
  const asks: OwnerAsk[] = [];
  const ctx: ToolCtx = { workspace: "/w", thread: "t-ask-owner", signal: new AbortController().signal, seen: new Map(), ask: async (ask) => (asks.push(ask), answer(ask)), ...extra };
  return { ctx, asks };
}

const REQUEST = "Please sign in here, then hand back";

test("askOwner goes alone, and the model can't send it with text", () => {
  const tool = typeTool(fakeSessions({ open: true, takes: true }).sessions);
  expect(tool.parse({ askOwner: REQUEST })).toEqual({ askOwner: REQUEST });
  expect(() => tool.parse({ askOwner: REQUEST, ref: "e1", text: "x" })).toThrow();
  expect(() => tool.parse({ askOwner: REQUEST, key: "Enter" })).toThrow();
  expect(tool.title({ askOwner: REQUEST })).toBe("ask the owner to take over the browser");
});

test("the owner takes over from a once-only card, and the agent goes on after hand back with the note", async () => {
  const fake = fakeSessions({ open: true, takes: true });
  const { ctx, asks } = ctxWith(() => (fake.take(), true));
  const result = await typeTool(fake.sessions).run({ askOwner: REQUEST }, ctx);
  expect(asks).toEqual([{ tool: "browser_take_over", reason: expect.stringContaining("never sees what you type"), summary: REQUEST, once: true }]);
  expect(fake.sent.map(({ op, args }) => [op, args])).toEqual([["tabs", { action: "list" }]]);
  // Stop reaches the wait: the call carries the step's signal.
  expect(fake.sent[0]!.chat.signal).toBe(ctx.signal);
  expect(result.isError).toBeUndefined();
  expect(result.output.startsWith(`${NOTE}\n\nThe owner handed the browser back.`)).toBe(true);
  // The page a sign-in sent the owner to keeps its code and token out of the frame and the tab line.
  expect(result.output).toContain("Tab t1 of 1: https://example.com/account ");
  expect(result.output).not.toContain("OAUTH-CODE-123");
  expect(result.output).not.toContain("TOKEN-456");
});

test("Not now, an answer without taking over, no open browser, and another chat's message each leave the browser alone", async () => {
  const denied = fakeSessions({ open: true, takes: true });
  const no = await typeTool(denied.sessions).run({ askOwner: REQUEST }, ctxWith(() => false).ctx);
  expect([no.isError, no.output]).toEqual([true, expect.stringContaining("The owner didn't take over the browser")]);

  const untaken = fakeSessions({ open: true, takes: false });
  const answered = await typeTool(untaken.sessions).run({ askOwner: REQUEST }, ctxWith(() => (untaken.take(), true)).ctx);
  expect(answered.output).toBe("The owner answered but didn't take over the browser.");

  const closed = fakeSessions({ open: false, takes: true });
  const unopened = ctxWith(() => true);
  const none = await typeTool(closed.sessions).run({ askOwner: REQUEST }, unopened.ctx);
  expect([none.isError, unopened.asks]).toEqual([true, []]);

  const peer = ctxWith(() => true, { peer: { sender: "t-other", message: "m1", originThread: "t-other" } as ToolCtx["peer"] });
  const refused = await typeTool(fakeSessions({ open: true, takes: true }).sessions).run({ askOwner: REQUEST }, peer.ctx);
  expect([refused.output, peer.asks]).toEqual(["Only a reply to the owner's own message can ask the owner to take over the browser.", []]);
  for (const fake of [denied, untaken, closed]) expect(fake.sent).toEqual([]);
});
