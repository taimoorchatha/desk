// The host's side of the owner's turn (GitHub issue #109): input reaches the
// page only while the owner has taken over, every answer is silent about what
// was typed, and the owner's frames come faster and unmasked. Against the
// Playwright stand-in.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHost } from "../../src/browser/host.ts";
import { results, run, standIn } from "./stand-in.ts";

const workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-owner-input-")));
afterAll(() => rmSync(workspace, { recursive: true, force: true }));

const START = { id: 1, op: "start", args: { chromium: "/cr/chrome-headless-shell", workspace, readEnvFiles: false, localPorts: [] } };
const SECRET = "hunter2-owner-only";

// A page that records what reaches its mouse and keyboard.
function inputPage() {
  const done: unknown[][] = [];
  const parts = {
    mouse: {
      click: async (x: number, y: number) => void done.push(["click", x, y]),
      wheel: async (dx: number, dy: number) => void done.push(["wheel", dx, dy]),
    },
    keyboard: {
      type: async (text: string) => void done.push(["type", text]),
      insertText: async (text: string) => void done.push(["insert", text]),
      press: async (key: string) => void done.push(["press", key]),
    },
  };
  return { fake: standIn(null, parts), done };
}

test("input reaches the page only while the owner has taken over, and no answer repeats what was typed", async () => {
  const { fake, done } = inputPage();
  const input = (id: number, args: object) => ({ id, op: "input", args });
  const replies = await run(fake, [
    START,
    input(2, { kind: "text", text: SECRET }),
    { id: 3, op: "owner", args: { on: true } },
    input(4, { kind: "click", x: 640, y: 400 }),
    input(5, { kind: "text", text: SECRET }),
    input(6, { kind: "key", key: "Enter" }),
    input(7, { kind: "wheel", dx: 0, dy: 300 }),
    input(10, { kind: "paste", text: SECRET }),
    input(11, { kind: "text", text: "x".repeat(1_001) }),
    { id: 8, op: "owner", args: { on: false } },
    input(9, { kind: "key", key: "Backspace" }),
  ]);
  const refused = { ok: false, error: "The owner hasn't taken over this browser, so desk sent the page nothing." };
  expect(results(replies)).toEqual([
    { id: 2, ...refused },
    { owner: true },
    { done: true },
    { done: true },
    { done: true },
    { done: true },
    { done: true },
    { id: 11, ok: false, error: expect.stringMatching(/^bad args for input: text:/) },
    { owner: false },
    { id: 9, ...refused },
  ]);
  expect(done).toEqual([
    ["click", 640, 400],
    ["type", SECRET],
    ["press", "Enter"],
    ["wheel", 0, 300],
    ["insert", SECRET],
  ]);
  expect(JSON.stringify(replies)).not.toContain(SECRET);
  // Handing back names the tab the owner leaves the agent on.
  expect(replies[9]).toMatchObject({ id: 8, ok: true, result: { owner: false, tab: { id: "t1", url: "about:blank", of: 1 } } });
});

test("the owner's addresses go by the agent's URL rules, and a bad input is refused", async () => {
  const fake = standIn(null, { reload: async () => null });
  const replies = await run(fake, [
    START,
    { id: 2, op: "owner", args: { on: true } },
    { id: 3, op: "input", args: { kind: "open", url: "http://127.0.0.1:9/admin" } },
    { id: 4, op: "input", args: { kind: "open", url: "https://example.com/login" } },
    { id: 5, op: "input", args: { kind: "go", go: "reload" } },
    { id: 6, op: "input", args: { kind: "text", text: "x", html: "<b>" } },
  ]);
  const [, refused, opened, reloaded, bad] = results(replies) as { ok?: boolean; error?: string; done?: boolean }[];
  expect(refused).toMatchObject({ ok: false });
  expect(refused!.error).toContain("closed to the browser");
  expect(opened).toEqual({ done: true });
  expect(reloaded).toEqual({ done: true });
  expect(bad).toMatchObject({ ok: false });
  expect(fake.seen.gotos).toEqual(["https://example.com/login"]);
});

test("a click that opens a window, as a sign-in does, moves the owner's view to it", async () => {
  const fake = standIn(null, { mouse: { click: async () => void fake.popup() } });
  const replies = await run(fake, [START, { id: 2, op: "owner", args: { on: true } }, { id: 3, op: "input", args: { kind: "click", x: 1, y: 1 } }]);
  expect(replies[2]).toMatchObject({ id: 3, ok: true, result: { done: true, tab: { id: "t2", of: 2 } } });
});

test("while the owner has the browser its frames come five a second and unmasked; watching alone sends one a second, masked", async () => {
  const masks: number[] = [];
  const parts = {
    screenshot: async (options: { mask: unknown[] }) => (masks.push(options.mask.length), Buffer.from("frame")),
    frames: () => [{ url: () => "about:blank", locator: () => ({}) }],
  };
  const fake = standIn(null, parts);
  const lines: { event?: string }[] = [];
  const counts: number[] = [];
  let next = () => {};
  const step = () => new Promise<void>((resolve) => (next = resolve));
  async function* requests() {
    yield JSON.stringify(START);
    yield JSON.stringify({ id: 2, op: "watch", args: { on: true } });
    await Bun.sleep(1_100);
    counts.push(lines.filter((line) => line.event === "frame").length);
    const answered = step();
    yield JSON.stringify({ id: 3, op: "owner", args: { on: true } });
    await answered;
    await Bun.sleep(1_100);
    counts.push(lines.filter((line) => line.event === "frame").length);
  }
  await runHost({
    launch: fake.launch,
    lines: requests(),
    write: (line) => {
      const parsed = JSON.parse(line);
      lines.push(parsed);
      if (parsed.id === 3) next();
    },
  });
  const [watched, owned] = counts as [number, number];
  expect(watched).toBeLessThanOrEqual(2);
  expect(owned - watched).toBeGreaterThanOrEqual(4);
  expect(masks[0]).toBe(1);
  expect(masks.at(-1)).toBe(0);
}, 15_000);

test("the agent gets the pages the owner reached without their query and fragment, and its own pages whole", async () => {
  const main = { url: () => "https://example.com/mid?otp=424242" };
  const fake = standIn(null, { mainFrame: () => main });
  const replies = await run(fake, [
    START,
    { id: 2, op: "navigate", args: { url: "https://example.com/start?q=agent" } },
    { id: 3, op: "owner", args: { on: true } },
    () => fake.pages[0]!.emit("framenavigated", main),
    { id: 4, op: "input", args: { kind: "open", url: "https://example.com/cb?code=OAUTH-CODE-123#access_token=TOKEN-456" } },
    { id: 5, op: "owner", args: { on: false } },
    { id: 6, op: "tabs", args: { action: "list" } },
    { id: 7, op: "navigate", args: { url: "https://example.com/mid?otp=424242" } },
    { id: 8, op: "navigate", args: { url: "https://example.com/next?page=2#top" } },
  ]);
  const urls = (replies as { result: { url?: string; tab: { url: string }; tabs?: { url: string }[] } }[]).map((reply) => reply.result);
  expect(urls[1]).toMatchObject({ url: "https://example.com/start?q=agent", tab: { url: "https://example.com/start?q=agent" } });
  expect(urls[4]!.tab.url).toBe("https://example.com/cb");
  expect(urls[5]).toMatchObject({ tabs: [{ url: "https://example.com/cb" }], tab: { url: "https://example.com/cb" } });
  // A page the owner passed through stays cut when the agent comes back to it.
  expect(urls[6]).toMatchObject({ url: "https://example.com/mid", tab: { url: "https://example.com/mid" } });
  expect(urls[7]).toMatchObject({ url: "https://example.com/next?page=2#top" });
  for (const secret of ["OAUTH-CODE-123", "TOKEN-456", "424242"]) expect(JSON.stringify(replies)).not.toContain(secret);
});
