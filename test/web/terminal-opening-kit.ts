// A stand-in for desk's terminal routes, for the tests of opening, seeing and
// switching terminals (TML): the switch, the list, and what the page sent.
import { act, type ReactNode } from "react";
import { installDom } from "./dom.ts";

export type FakeTerminal = { id: string; folder: string; title: string; state: "running" | "exited" };
export type Sent = { method: string; path: string; body?: any };

export function fakeDesk(start: { on?: boolean; terminals?: FakeTerminal[]; inDevMode?: boolean; unreadable?: boolean; refuse?: { status: number; text: string }; settingsFile?: object; offText?: string } = {}) {
  const desk = {
    on: start.on ?? false,
    inDevMode: start.inDevMode ?? false,
    terminals: start.terminals ?? [],
    settingsFile: (start.settingsFile ?? {}) as Record<string, unknown>,
    sent: [] as Sent[],
    // What POST /api/terminals answers instead of creating one.
    refuse: start.refuse,
  };
  const terminalSwitches = () => (start.unreadable ? null : { on: desk.on, inDevMode: desk.inDevMode, maxRunning: 6, scrollbackKB: 1024 });
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    desk.sent.push({ method, path, body });
    if (path === "/api/terminals") {
      if (!desk.on) return new Response(start.offText ?? "The terminal is off. Turn it on in Settings, Terminal.", { status: 403 });
      if (method === "GET") return Response.json(desk.terminals);
      if (desk.refuse) return new Response(desk.refuse.text, { status: desk.refuse.status });
      desk.terminals.push({ id: "new1", folder: body.folder ?? "/home/me/work", title: "", state: "running" });
      return Response.json({ id: "new1", folder: body.folder ?? "/home/me/work", shell: "/bin/zsh" });
    }
    if (path === "/api/guard-rails") return Response.json({ rails: [], versions: [], terminal: terminalSwitches() });
    if (path === "/api/guard-rails/terminal") {
      if (desk.refuse) return new Response(desk.refuse.text, { status: desk.refuse.status });
      Object.assign(desk, { on: body.on ?? desk.on, inDevMode: body.inDevMode ?? desk.inDevMode });
      return Response.json({ rails: [], versions: [], terminal: terminalSwitches() });
    }
    if (path === "/api/settings") {
      if (method === "PUT") desk.settingsFile = { ...desk.settingsFile, ...body.settings };
      return Response.json({ file: desk.settingsFile });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return desk;
}

export const propsOf = (node: any) => node[Object.keys(node).find((name) => name.startsWith("__reactProps"))!];

export function findAll(root: any, match: (node: any) => boolean, into: any[] = []): any[] {
  if (match(root)) into.push(root);
  for (const child of root.childNodes ?? []) findAll(child, match, into);
  return into;
}

export const byText = (root: any, tag: string, text: string) => findAll(root, (node) => node.tagName === tag && node.textContent.includes(text))[0];

export async function renderInto(ui: ReactNode) {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(ui));
  return {
    container: dom.container,
    text: () => dom.container.textContent as string,
    async done() {
      await act(async () => root.unmount());
      dom.uninstall();
    },
  };
}
