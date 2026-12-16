import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ConnectionSection } from "../../src/web/packages/settings/connection.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
// Unmounts even when a test fails midway, so no later file sees the fake DOM.
let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  globalThis.fetch = realFetch;
});

const SAVED = { llm: "anthropic", provider: "anthropic", keySource: "file" };
const FAKE = { llm: "fake", provider: null, keySource: null, reason: "the ant profile: no working credentials" };

// Answers /api/status with `status` and a DELETE with `afterDelete`, recording each request.
function fakeServer(status: object, afterDelete: Response) {
  const requests: { method: string; url: string; contentType?: string }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const contentType = new Headers(init?.headers).get("content-type") ?? undefined;
    requests.push({ method, url, contentType });
    return method === "DELETE" ? afterDelete : Response.json(status);
  }) as typeof fetch;
  return requests;
}

async function renderSection() {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<ConnectionSection />));
  const buttons = () => {
    const found: any[] = [];
    const walk = (node: any) => {
      if (node.tagName === "button") found.push(node);
      node.childNodes?.forEach(walk);
    };
    walk(dom.container);
    return found;
  };
  const click = async (button: any) => {
    const props = button[Object.keys(button).find((key) => key.startsWith("__reactProps"))!];
    await act(async () => props.onClick());
  };
  unmount = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { text: () => dom.container.textContent as string, buttons, click };
}

test("a saved key offers Disconnect, which deletes it and shows what desk fell back to", async () => {
  const requests = fakeServer(SAVED, Response.json(FAKE));
  const ui = await renderSection();
  const [button] = ui.buttons();
  expect(button.textContent).toBe("Disconnect saved key");
  expect(ui.text()).toContain("To undo, paste the key again.");
  await ui.click(button);
  const deleted = requests.find((request) => request.method === "DELETE");
  expect(deleted).toEqual({ method: "DELETE", url: "/api/credentials", contentType: "application/json" });
  expect(ui.text()).toContain("desk runs on the fake model");
  expect(ui.buttons()).toHaveLength(0);
});

test("after Disconnect the pickers' model list is asked for again", async () => {
  const requests = fakeServer(SAVED, Response.json(FAKE));
  const ui = await renderSection();
  await ui.click(ui.buttons()[0]);
  const urls = requests.map((request) => `${request.method} ${request.url}`);
  const deletedAt = urls.indexOf("DELETE /api/credentials");
  expect(urls.slice(deletedAt)).toContain("GET /api/models");
});

test("a key from the environment or the ant profile offers no Disconnect", async () => {
  for (const keySource of ["env", "ant-profile"]) {
    fakeServer({ ...SAVED, keySource }, Response.json(FAKE));
    const ui = await renderSection();
    expect(ui.buttons()).toHaveLength(0);
    await unmount?.();
  }
});

test("a refused Disconnect shows desk's words and keeps the button", async () => {
  fakeServer(SAVED, new Response("Session expired", { status: 401 }));
  const ui = await renderSection();
  await ui.click(ui.buttons()[0]);
  expect(ui.text()).toContain("Session expired");
  expect(ui.buttons()).toHaveLength(1);
});
