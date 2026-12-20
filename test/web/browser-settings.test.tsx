// Settings → Browser for agents (docs/spec/browser.md, BR10b): sizes before
// the install, progress from live.status, the version once installed, Remove,
// and the local ports as permissions.json has them. desk's routes are faked,
// so nothing is downloaded.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import "../../src/web/packages/index.ts";
import { BrowserSettings } from "../../src/web/packages/browser/settings.tsx";
import { contributionsOf } from "../../src/web/slots.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const NOT_INSTALLED = { installed: false, version: null, platform: "mac-arm64", downloadBytes: 107_967_426, diskBytes: 200_000_000, installing: false, error: null };
const INSTALLING = { ...NOT_INSTALLED, installing: true };
const INSTALLED = { ...NOT_INSTALLED, installed: true, version: "Chrome for Testing 161.0.8219.4" };
const NO_PORTS = { id: "browser-ports", detail: "None: the agent's browser can't reach anything running on this machine.", howToChange: "browser.localPorts in permissions.json." };

let browserState: object = NOT_INSTALLED;
let portsRail: object = NO_PORTS;
let removeRefusal: string | null = null;
const requests: string[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  browserState = NOT_INSTALLED;
  portsRail = NO_PORTS;
  removeRefusal = null;
  requests.length = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    requests.push(`${method} ${url}`);
    // desk's guard (src/http/guard.ts) refuses any write without a JSON body type.
    const isJson = new Headers(init?.headers).get("content-type") === "application/json";
    if (method !== "GET" && !isJson) return new Response("Body must be application/json", { status: 415 });
    if (url === "/api/guard-rails") return Response.json({ rails: [{ id: "network", detail: "x", howToChange: "y" }, portsRail], versions: [] });
    if (method === "POST") {
      browserState = INSTALLING;
      return Response.json({ installing: true }, { status: 202 });
    }
    if (method === "DELETE" && removeRefusal !== null) return new Response(removeRefusal, { status: 409 });
    if (method === "DELETE") browserState = NOT_INSTALLED;
    return Response.json(browserState);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function findAll(at: any, match: (node: any) => boolean, found: any[] = []): any[] {
  if (match(at)) found.push(at);
  for (const child of at.childNodes ?? []) findAll(child, match, found);
  return found;
}
const button = (root: any, text: string) => findAll(root, (node) => node.tagName === "button" && node.textContent === text)[0];
// Lets the fetches the section started answer and render.
const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 5)));

async function mounted(store: Store, check: (container: any) => Promise<void>) {
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () =>
      root.render(
        <StoreContext.Provider value={store}>
          <BrowserSettings />
        </StoreContext.Provider>,
      ),
    );
    await settle();
    await check(dom.container);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

const status = (store: Store, text: string) => store.apply({ type: "live.status", thread: "desk-browser-install", executionId: "install", text });

test("the browser package adds its section to Settings", () => {
  expect(contributionsOf("settings.section").some((each) => each.render === BrowserSettings)).toBe(true);
});

test("before the install the section states the download and the disk space, and the ports", async () => {
  await mounted(createStore(), async (container) => {
    const text = container.textContent;
    expect(text).toContain("Not installed. The download is 108 MB, and it takes about 200 MB on disk.");
    expect(text).toContain("Local ports: None: the agent's browser can't reach anything running on this machine.");
    expect(button(container, "Install")).toBeDefined();
    expect(button(container, "Remove")).toBeUndefined();
  });
});

test("Install starts the install, progress shows from live.status, and its end shows the version", async () => {
  const store = createStore();
  await mounted(store, async (container) => {
    await act(async () => props(button(container, "Install")).onClick());
    expect(requests).toContain("POST /api/browser/install");
    expect(container.textContent).toContain("Starting the download…");
    expect(props(button(container, "Install")).disabled).toBe(true);
    await act(async () => status(store, "Downloading Chromium: 40 of 108 MB"));
    expect(container.textContent).toContain("Downloading Chromium: 40 of 108 MB");
    browserState = INSTALLED;
    await act(async () => status(store, "Installed: Chrome for Testing 161.0.8219.4"));
    await settle();
    expect(container.textContent).toContain("Installed: Chrome for Testing 161.0.8219.4");
    expect(button(container, "Install")).toBeUndefined();
  });
});

test("Remove asks desk to remove Chromium, and the section says it isn't installed", async () => {
  browserState = INSTALLED;
  await mounted(createStore(), async (container) => {
    await act(async () => props(button(container, "Remove")).onClick());
    await settle();
    expect(requests).toContain("DELETE /api/browser");
    expect(container.textContent).toContain("Not installed.");
  });
});

test("a refused Remove says why, and the section still says it's installed", async () => {
  browserState = INSTALLED;
  removeRefusal = "A browser is busy. Remove it once that ends.";
  await mounted(createStore(), async (container) => {
    await act(async () => props(button(container, "Remove")).onClick());
    await settle();
    expect(container.textContent).toContain("Installed: Chrome for Testing 161.0.8219.4");
    expect(container.textContent).toContain("A browser is busy. Remove it once that ends.");
  });
});

test("a failed install says why", async () => {
  browserState = { ...NOT_INSTALLED, error: "The download's SHA-256 didn't match." };
  await mounted(createStore(), async (container) => {
    expect(container.textContent).toContain("The last install failed: The download's SHA-256 didn't match.");
  });
});

test("the ports show as permissions.json has them", async () => {
  portsRail = { ...NO_PORTS, detail: "The agent's browser can reach 1 port on this machine: 8765." };
  await mounted(createStore(), async (container) => {
    expect(container.textContent).toContain("Local ports: The agent's browser can reach 1 port on this machine: 8765.");
  });
});
