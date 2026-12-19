// A stand-in for Playwright, shared by the host's tests (host.test.ts, act.test.ts).
import type { Browser, LaunchOptions } from "playwright-core";
import { runHost } from "../../src/browser/host.ts";

// A stand-in for the few Playwright calls the host makes. Its first page takes
// pageParts; `popup` opens another page the way a page's window.open does.
export function standIn(serverAddr: { ipAddress: string; port: number } | null = null, pageParts: object = {}) {
  const seen = { launch: [] as LaunchOptions[], contexts: [] as unknown[], scripts: [] as unknown[], gotos: [] as string[], closed: 0 };
  const handlers: { route?: (route: unknown) => unknown; socket?: (socket: unknown) => unknown; page?: (page: unknown) => unknown } = {};
  const pages: FakePage[] = [];
  const makePage = (parts: object = {}) => {
    let current = "about:blank";
    const listeners: Record<string, ((payload: unknown) => unknown)[]> = {};
    const emit = (event: string, payload?: unknown) => (listeners[event] ?? []).forEach((listener) => listener(payload));
    const page: FakePage = {
      goto: async (url: string) => {
        seen.gotos.push(url);
        current = url;
        return { url: () => url, status: () => 200, serverAddr: async () => serverAddr };
      },
      url: () => current,
      title: async () => "Title",
      frames: () => [{ url: () => current }],
      on: (event: string, listener: (payload: unknown) => unknown) => void (listeners[event] ??= []).push(listener),
      close: async () => emit("close"),
      emit,
      ...parts,
    };
    pages.push(page);
    handlers.page?.(page);
    return page;
  };
  const context = {
    addInitScript: async (script: unknown) => seen.scripts.push(script),
    route: async (_match: unknown, handler: (route: unknown) => unknown) => (handlers.route = handler),
    routeWebSocket: async (_match: unknown, handler: (socket: unknown) => unknown) => (handlers.socket = handler),
    on: (_event: "page", handler: (page: unknown) => unknown) => (handlers.page = handler),
    newPage: async () => makePage(pages.length === 0 ? pageParts : {}),
  };
  const browser = {
    newContext: async (options: unknown) => (seen.contexts.push(options), context),
    close: async () => void (seen.closed += 1),
  };
  const launch = async (options: LaunchOptions) => (seen.launch.push(options), browser as unknown as Browser);
  const route = async (url: string) => {
    let outcome = "";
    const fake = { request: () => ({ url: () => url }), continue: async () => void (outcome = "continue"), abort: async (code: string) => void (outcome = `abort ${code}`) };
    await handlers.route!(fake);
    return outcome;
  };
  const socket = (url: string) => {
    let outcome: unknown;
    handlers.socket!({ url: () => url, connectToServer: () => (outcome = "connected"), close: (options: unknown) => (outcome = options) });
    return outcome;
  };
  return { launch, seen, route, socket, pages, popup: (parts?: object) => makePage(parts) };
}
export type FakePage = Record<string, unknown> & { url: () => string; emit: (event: string, payload?: unknown) => void };

// Sends each request once the one before it is answered. A function in the
// list runs at that point instead, so a test can act between requests.
export async function run(fake: ReturnType<typeof standIn>, requests: (object | string | (() => unknown))[]) {
  const replies: unknown[] = [];
  async function* lines() {
    for (const request of requests) {
      if (typeof request === "function") await request();
      else yield typeof request === "string" ? request : JSON.stringify(request);
    }
  }
  await runHost({ launch: fake.launch, lines: lines(), write: (line) => replies.push(JSON.parse(line)) });
  return replies;
}

// Each reply's result without the tab line every result ends with, or the failed reply itself.
export function results(replies: unknown[]) {
  return replies.slice(1).map((reply) => {
    const result = (reply as { result?: { tab?: unknown } }).result;
    if (!result) return reply;
    const { tab: _tab, ...rest } = result;
    return rest;
  });
}

