// A new chat pins the skills it found and lists them in its system prompt,
// once, at creation (docs/spec/m5a.md, "Pinning").
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { threadEvents } from "../../src/store/events.ts";
import type { EventData, ModelInfo } from "../../src/types.ts";
import { startDesk } from "../http/server.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), `desk-skills-home-${process.pid}-`)));
const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = home;
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

let desk: ReturnType<typeof startDesk>;
beforeEach(() => {
  desk = startDesk();
});
afterEach(() => desk.stop());

function skill(root: string, folder: string, description: string) {
  const path = join(root, folder, "SKILL.md");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\ndescription: ${description}\n---\nBody.\n`);
}

async function newThread(body: unknown = {}): Promise<EventData["thread.created"]> {
  const res = await desk.api("/api/threads", body);
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  return threadEvents(desk.db, id)[0]!.data as EventData["thread.created"];
}

skill(join(home, ".claude", "skills"), "greet", "Use when the owner asks to be greeted");

test("a new chat lists the owner's skills in its prompt and pins every skill it found", async () => {
  const workspace = desk.deps.defaults.workspace;
  skill(join(workspace, ".agents", "skills"), "deploy", "Ship it");
  const created = await newThread();
  expect(created.system).toContain("\n\nSkills: ");
  expect(created.system).toContain("- greet: Use when the owner asks to be greeted");
  expect(created.system).not.toContain("Ship it");
  expect(created.skills!.map((each) => [each.name, each.source])).toEqual([
    ["greet", "home"],
    ["deploy", "workspace"],
  ]);
});

test("a skill added later doesn't reach a chat made before it", async () => {
  const before = await newThread();
  skill(join(home, ".agents", "skills"), "later", "Added later");
  const after = await newThread();
  expect(before.system).not.toContain("later");
  expect(after.system).toContain("- later: Added later");
  expect(before.skills!.length + 1).toBe(after.skills!.length);
  rmSync(join(home, ".agents"), { recursive: true });
});

test("a chat on an agent program loads no skills: the agent brings its own", async () => {
  const kiro: ModelInfo = { id: "kiro", name: "Kiro", contextWindow: 1000, efforts: [], provider: "kiro" };
  desk.deps.models = async () => [kiro];
  const created = await newThread({ provider: "kiro", model: "kiro" });
  expect(created.provider).toBe("kiro");
  expect(created.skills).toBeUndefined();
  expect(created.system).not.toContain("Skills: ");
});

// docs/spec/m5a.md: "Turned off: the skill tool and the catalogue go away".
test("with the skills package off, a new chat has neither the catalogue nor the skill tool", async () => {
  writeFileSync(desk.deps.settingsFile!, JSON.stringify({ disabledPackages: ["skills"] }));
  const created = await newThread();
  expect(created.system).not.toContain("Skills: ");
  expect(created.skills).toBeUndefined();
  expect(created.tools!.map((tool) => tool.name)).not.toContain("skill");
  writeFileSync(desk.deps.settingsFile!, "{}");
  const on = await newThread();
  expect(on.tools!.map((tool) => tool.name)).toContain("skill");
});
