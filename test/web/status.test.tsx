// What the page shows from /api/status, which only a client render fetches.
import { afterEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { GUARD_RAILS_CHANGED } from "../../src/web/api.ts";
import { App } from "../../src/web/app.tsx";
import { connect } from "../../src/web/packages/connect.tsx";
import { definePackage, register, unregister, type StatusItemProps } from "../../src/web/slots.tsx";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

afterEach(() => {
  delete (globalThis as any).location;
  (globalThis.fetch as any).mockRestore?.();
  delete (globalThis as any).history;
  delete (globalThis as any).matchMedia;
});

async function renderWithStatus(status: Response): Promise<string> {
  // Each request gets its own copy: the model list is fetched too, in a file run alone.
  spyOn(globalThis, "fetch").mockImplementation((async () => status.clone()) as any);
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
  expect(text).toContain("isn't signed in");
  expect(text).toContain("desk link");
});

test("a desk started unsandboxed shows a red banner that says so", async () => {
  const status = { llm: "anthropic", version: "1", defaultWorkspace: "/w", sandbox: { unsandboxed: true } };
  expect(await renderWithStatus(Response.json(status))).toContain("Unsandboxed: desk was started with DESK_UNSANDBOXED=1");
});

test("a sandbox turned off in Settings shows the same red banner, naming where to turn it back on", async () => {
  const status = { llm: "anthropic", version: "1", defaultWorkspace: "/w", sandbox: { unsandboxed: true, by: "settings" } };
  const text = await renderWithStatus(Response.json(status));
  expect(text).toContain("Unsandboxed: you turned the sandbox off in Settings → Guard rails, so commands run with your whole account, your files and the network.");
  expect(text).not.toContain("DESK_UNSANDBOXED");
});

test("a sandbox back on while programs started without it still run keeps the red banner, saying so", async () => {
  const status = { llm: "anthropic", version: "1", defaultWorkspace: "/w", sandbox: { unsandboxed: true, by: "still-running" } };
  const text = await renderWithStatus(Response.json(status));
  expect(text).toContain("Unsandboxed: the sandbox is back on, but programs started while it was off still run");
  expect(text).not.toContain("DESK_UNSANDBOXED");
});

test("turning the sandbox off in Settings shows the banner at once, with no reload", async () => {
  let sandbox: object = { kind: "seatbelt" };
  spyOn(globalThis, "fetch").mockImplementation((async () => Response.json({ llm: "anthropic", version: "1", defaultWorkspace: "/w", sandbox })) as any);
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  (globalThis as any).history = { replaceState() {} };
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={createStore()} />));
    expect(dom.container.textContent).not.toContain("Unsandboxed");
    sandbox = { unsandboxed: true, by: "settings" };
    await act(async () => window.dispatchEvent(new Event(GUARD_RAILS_CHANGED)));
    expect(dom.container.textContent).toContain("Unsandboxed: you turned the sandbox off");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

// Another tab's Settings, or the owner's editor on permissions.json: this tab hears no GUARD_RAILS_CHANGED.
test("the sandbox turned off outside this tab shows the banner on coming back, or on opening another chat", async () => {
  let sandbox: object = { kind: "seatbelt" };
  spyOn(globalThis, "fetch").mockImplementation((async () => Response.json({ llm: "anthropic", version: "1", defaultWorkspace: "/w", sandbox })) as any);
  (globalThis as any).location = { hash: "#t-a", pathname: "/", search: "" };
  (globalThis as any).history = { replaceState() {} };
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={createStore()} />));
    expect(dom.container.textContent).not.toContain("Unsandboxed");

    sandbox = { unsandboxed: true, by: "settings" };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(dom.container.textContent).toContain("Unsandboxed: you turned the sandbox off");

    sandbox = { kind: "seatbelt" };
    (globalThis as any).location.hash = "#t-b";
    await act(async () => window.dispatchEvent(new Event("hashchange")));
    expect(dom.container.textContent).not.toContain("Unsandboxed");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("a sandboxed desk shows no such banner", async () => {
  const status = { llm: "anthropic", version: "1", defaultWorkspace: "/w", sandbox: { kind: "seatbelt" } };
  expect(await renderWithStatus(Response.json(status))).not.toContain("Unsandboxed");
});

test("on the fake model, connect's status item shows a banner and opens the connect screen once", async () => {
  const status = { llm: "fake", version: "1", defaultWorkspace: "/w", sandbox: { kind: "seatbelt" } };
  expect(await renderWithStatus(Response.json(status))).toContain("Fake model: replies are canned. Connect a model");
  expect(location.hash).toBe("#connect");
});

test("with connect off, desk stays on the fake model without its banner, and other status items show", async () => {
  const OwnItem = ({ status }: StatusItemProps) => <p>{`own item, ${status?.llm}`}</p>;
  unregister(connect.id);
  register(definePackage({ id: "test-status", slots: { status: { render: OwnItem } } }));
  try {
    const text = await renderWithStatus(Response.json({ llm: "fake", version: "1", defaultWorkspace: "/w" }));
    expect(text).toContain("own item, fake");
    expect(text).not.toContain("Fake model");
    expect(location.hash).toBe("");
  } finally {
    unregister("test-status");
    register(connect);
  }
});

// The banner remounts as a page opens and closes, so leaving the connect
// screen for the fake model must not send desk back to it.
test("leaving the connect screen for the fake model stays there", async () => {
  spyOn(globalThis, "fetch").mockImplementation((async () => Response.json({ llm: "fake", version: "1", defaultWorkspace: "/w" })) as any);
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  (globalThis as any).history = { replaceState() {} };
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={createStore()} />));
    expect(location.hash).toBe("#connect");
    for (const hash of ["#connect", ""]) {
      location.hash = hash;
      await act(async () => window.dispatchEvent(new Event("hashchange")));
    }
    expect(location.hash).toBe("");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});
