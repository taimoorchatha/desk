// What the page shows from /api/status, which only a client render fetches.
import { afterEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

afterEach(() => {
  (globalThis.fetch as any).mockRestore?.();
  delete (globalThis as any).history;
  delete (globalThis as any).matchMedia;
});

async function renderWithStatus(status: Response): Promise<string> {
  spyOn(globalThis, "fetch").mockResolvedValue(status);
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  // The pane shell clears the URL's hash while no chat is open.
  (globalThis as any).history = { replaceState() {} };
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => {
      root.render(<App store={createStore()} />);
    });
    const text = dom.container.textContent;
    await act(async () => {
      root.unmount();
    });
    return text;
  } finally {
    dom.uninstall();
  }
}

test("the sidebar's footer shows desk's version", async () => {
  const status = { llm: "fake", version: "9.8.7", defaultWorkspace: "/w", sandbox: { kind: "seatbelt" } };
  expect(await renderWithStatus(Response.json(status))).toContain("desk 9.8.7");
});

test("a signed-out browser is told to run desk link", async () => {
  const text = await renderWithStatus(new Response("Unauthorized", { status: 401 }));
  expect(text).toContain("not signed in");
  expect(text).toContain("desk link");
});

test("a desk started unsandboxed shows a red banner that says so", async () => {
  const status = { llm: "anthropic", version: "1", defaultWorkspace: "/w", sandbox: { unsandboxed: true } };
  expect(await renderWithStatus(Response.json(status))).toContain("Unsandboxed: desk was started with DESK_UNSANDBOXED=1");
});

test("a sandboxed desk shows no such banner", async () => {
  const status = { llm: "anthropic", version: "1", defaultWorkspace: "/w", sandbox: { kind: "seatbelt" } };
  expect(await renderWithStatus(Response.json(status))).not.toContain("Unsandboxed");
});
