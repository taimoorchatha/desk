// Settings → Skills (#120): the owner's own skills, and for each folder a
// chat uses, "Trust this workspace"; once trusted, its skills, each reviewed
// and approved by the text shown. Skill text is shown as text, never HTML.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { SkillsSection } from "../../src/web/packages/skills/settings.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const HASH = "a".repeat(64);
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function created(thread: string, workspace: string): StoredEvent {
  const data = { title: thread, model: "m", effort: "medium", system: "s", workspace };
  return { id: `e-${thread}`, origin: "n", originSeq: 1, thread, type: "thread.created", v: 1, at: "1", epoch: 0, data, cursor: 1 };
}

type Sent = { method: string; url: string; body?: any };

// A fake desk holding the folder's trust and the skill's approval.
function serve() {
  const requests: Sent[] = [];
  const state = { trusted: false, approved: false };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method: init?.method ?? "GET", url, body });
    if (url === "/api/skills/trust") state.trusted = body.trusted;
    if (url === "/api/skills/approve") state.approved = true;
    const greet = { name: "greet", description: "Say hi", path: "/home/.claude/skills/greet", hash: HASH, modelInvocable: true, state: "home" };
    if (url === "/api/skills") return Response.json({ home: [greet], homeSkipped: [], trusted: state.trusted ? ["/w"] : [], problem: null });
    const deploy = { name: "deploy", description: "<b>Ship</b> it", path: "/w/.claude/skills/deploy", hash: HASH, modelInvocable: true, state: state.approved ? "approved" : "not approved" };
    const skipped = [{ path: "/w/.agents/skills/synced", reason: "Claude Code's synced claude.ai skills" }];
    if (url.startsWith("/api/skills/folder")) return Response.json({ folder: "/w", trusted: state.trusted, skills: [deploy], skipped });
    if (url.startsWith("/api/skills/text")) return Response.json({ name: "deploy", hash: HASH, text: "Run <script>./ship.sh</script>\n", files: ["ship.sh"] });
    return Response.json({ ok: true });
  }) as typeof fetch;
  return requests;
}

async function render() {
  const store = createStore();
  store.apply({ type: "event", event: created("a", "/w") });
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () =>
    root.render(
      <StoreContext.Provider value={store}>
        <SkillsSection />
      </StoreContext.Provider>,
    ),
  );
  const all = (tag: string) => {
    const found: any[] = [];
    const walk = (each: any) => {
      if (String(each.tagName).toLowerCase() === tag) found.push(each);
      each.childNodes?.forEach(walk);
    };
    walk(dom.container);
    return found;
  };
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { text: () => dom.container.textContent as string, all, done };
}

const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

test("trust the folder, review the skill and approve that text", async () => {
  const requests = serve();
  const ui = await render();
  const button = (text: string) => ui.all("button").find((each) => each.textContent === text);
  expect(ui.text()).toContain("Your skills");
  expect(ui.text()).toContain("greetSay hi");
  expect(ui.text()).toContain("Trust this workspace: /w");
  // Untrusted, the folder's skills aren't fetched or shown.
  expect(ui.text()).not.toContain("deploy");

  const box = ui.all("input").find((each) => props(each).type === "checkbox");
  await act(async () => props(box).onChange({ target: { checked: true } }));
  expect(requests.find((each) => each.method === "PUT")).toEqual({ method: "PUT", url: "/api/skills/trust", body: { workspace: "/w", trusted: true } });
  expect(ui.text()).toContain("deploy · not approved");
  // Text, never HTML: the description's and the file's angle brackets show as written.
  expect(ui.text()).toContain("<b>Ship</b> it");
  expect(ui.all("b")).toEqual([]);
  expect(ui.text()).toContain("Skipped /w/.agents/skills/synced: Claude Code's synced claude.ai skills");

  await act(async () => props(button("Review to approve")).onClick());
  expect(ui.text()).toContain("Run <script>./ship.sh</script>");
  expect(ui.all("script")).toEqual([]);
  expect(ui.text()).toContain("Files beside it: ship.sh");
  await act(async () => props(button("Approve this text")).onClick());
  expect(requests.find((each) => each.url === "/api/skills/approve")).toEqual({ method: "POST", url: "/api/skills/approve", body: { workspace: "/w", name: "deploy", hash: HASH } });
  expect(ui.text()).toContain("deploy · approved");
  expect(button("Approve this text")).toBeUndefined();
  await ui.done();
});
