// The record's composer says where the chat goes on beside the agent it ran
// on (#142): there, when desk started it there; not there, when desk doesn't
// have that agent on; nothing when the owner picked another model or the
// record names no agent. Made-up agent names only.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { ContinueComposer, type Estimate } from "../../src/web/packages/import/continue.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
let answer: Partial<Estimate> = {};
beforeEach(() => {
  globalThis.fetch = (async (url: string) => {
    if (String(url).includes("/api/models")) return Response.json([]);
    const base = { model: "kiro", provider: "kiro", effort: "medium", efforts: [], tokens: 100, budget: 80_000, fits: true, summarizeTokens: 120, summarizeFits: true };
    return Response.json({ ...base, ...answer });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function composerText(estimate: Partial<Estimate>): Promise<string> {
  answer = estimate;
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<ContinueComposer thread="rec" autoFocus={false} />));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  const text = dom.container.textContent as string;
  await act(async () => root.unmount());
  dom.uninstall();
  return text;
}

test("a chat started on the agent it ran on says it goes on there", async () => {
  const text = await composerText({ recordAgent: { agent: "kiro", name: "Kiro", on: true } });
  expect(text).toContain("This chat ran on Kiro, so it goes on there.");
});

test("a named agent desk can pick is where the chat goes on", async () => {
  const text = await composerText({ recordAgent: { agent: "kiro", name: "Kiro", named: "Demo Reviewer", on: true, picksNamed: true } });
  expect(text).toContain('This chat ran on Kiro as the agent "Demo Reviewer", so it goes on there, on that agent.');
  expect(text).not.toContain("default agent");
});

test("a named agent desk can't pick is named, with why the agent starts on its default one", async () => {
  const text = await composerText({ recordAgent: { agent: "codex", name: "Codex", named: "demo-reviewer", on: true }, model: "codex", provider: "codex" });
  expect(text).toContain('This chat ran on Codex as the agent "demo-reviewer", so it goes on Codex.');
  expect(text).toContain("desk can't pick Codex's named agents, so it starts on its default agent.");
});

// Not listed covers off and on-but-not-found alike, so it says "available".
test("an agent desk doesn't list is named as not available, in the long-record choices too", async () => {
  const off = { recordAgent: { agent: "kiro", name: "Kiro", on: false }, model: "fake", provider: "anthropic" };
  const notOn = "This chat ran on Kiro, which isn't available in desk (Settings, Agents), so it goes on the model picked here.";
  expect(await composerText(off)).toContain(notOn);
  const long = await composerText({ ...off, fits: false, tokens: 100_000 });
  expect(long).toContain(notOn);
  expect(long).toContain("Continue with the recent part");
});

test("another model picked, no agent named, or a model list that didn't answer, says nothing about an agent", async () => {
  const picked = await composerText({ recordAgent: { agent: "kiro", name: "Kiro", on: true }, model: "fake", provider: "anthropic" });
  const none = await composerText({});
  const unknown = await composerText({ recordAgent: { agent: "kiro", name: "Kiro" }, model: "fake", provider: "anthropic" });
  for (const text of [picked, none, unknown]) {
    expect(text).toContain("Enter continues this chat here");
    expect(text).not.toContain("ran on");
  }
});
