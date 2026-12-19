// A new chat pins each tool source's tools and pins (docs/spec/connectors.md,
// decision 4), with the connectors the owner picked passed to the source.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installed } from "../../src/browser/install.ts";
import type { HttpDeps } from "../../src/http/routes.ts";
import { threadEvents } from "../../src/store/events.ts";
import { builtinTools, toApiTools, toolSources, type ToolSource } from "../../src/tools/registry.ts";
import type { EventData, ToolDef } from "../../src/types.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
let home: string;
let asked: (string[] | undefined)[];

// The registered sources (connectorTools) step aside for the stand-in, and come back after.
const registered = [...toolSources];

beforeEach(() => {
  toolSources.length = 0;
  desk = startDesk();
  // A fake desk home, so no test reads the owner's settings.
  home = realpathSync(mkdtempSync(join(tmpdir(), "desk-new-chat-connectors-")));
  (desk.deps as HttpDeps).settingsFile = join(home, "settings.json");
  asked = [];
});

afterEach(() => {
  toolSources.splice(0, toolSources.length, ...registered);
  desk.stop();
  rmSync(home, { recursive: true, force: true });
});

// New chats get the browser's tools only once Chromium is installed.
const builtins = installed() ? builtinTools : builtinTools.filter((tool) => !tool.name.startsWith("browser_"));

const search: ToolDef = { ...builtinTools[0]!, name: "notion__notion-search", description: "[Notion] Search." };
const PINNED = [{ id: "notion", name: "Notion", tools: [{ name: "notion__notion-search", mcpName: "notion-search", readOnly: true }] }];

// Gives Notion unless the owner picked connectors without it.
function notionSource(pins: Record<string, unknown> = { connectors: PINNED }): ToolSource {
  return {
    forNewChat(chosen) {
      asked.push(chosen);
      const wantsNotion = chosen === undefined || chosen.includes("notion");
      return wantsNotion ? { tools: [search], pinned: pins } : { tools: [], pinned: {} };
    },
    forPinned: () => [],
  };
}

async function created(body: unknown = {}): Promise<EventData["thread.created"]> {
  const res = await desk.api("/api/threads", body);
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  return threadEvents(desk.db, id)[0]!.data as EventData["thread.created"];
}

test("a source's tools join the built-ins in sorted order, with its pins, for every connector that is on", async () => {
  toolSources.push(notionSource());
  const made = await created();
  expect(made.tools).toEqual(toApiTools([...builtins, search]));
  expect(made.connectors).toEqual(PINNED);
  expect(asked).toEqual([undefined]);
});

test("the connectors the owner picked go to the source; none picked, none pinned", async () => {
  toolSources.push(notionSource());
  expect((await created({ connectors: ["notion"] })).connectors).toEqual(PINNED);
  const without = await created({ connectors: [] });
  expect(without.tools).toEqual(toApiTools(builtins));
  expect(without.connectors).toBeUndefined();
  expect(asked).toEqual([["notion"], []]);
});

test("a connector id that can't be one is refused before any source is asked", async () => {
  toolSources.push(notionSource());
  for (const connectors of [["Notion"], ["a__b"], ["x".repeat(21)], "notion"]) {
    expect((await desk.api("/api/threads", { connectors })).status).toBe(400);
  }
  expect(asked).toEqual([]);
});

test("a source's pins never replace a field desk sets", async () => {
  toolSources.push(notionSource({ connectors: PINNED, title: "Pinned", system: "evil", tools: [] }));
  const made = await created({ title: "Mine" });
  expect([made.title, made.system]).toEqual(["Mine", expect.stringMatching(/^You are a chat in desk/)]);
  expect(made.tools).toEqual(toApiTools([...builtins, search]));
});

test("with no source, a new chat has the built-ins and pins no connectors", async () => {
  const made = await created({ connectors: ["notion"] });
  expect(made.tools).toEqual(toApiTools(builtins));
  expect("connectors" in made).toBe(false);
});
