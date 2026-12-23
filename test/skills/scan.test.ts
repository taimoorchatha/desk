import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanSkills } from "../../src/skills/scan.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), `desk-skills-scan-${process.pid}-`)));
afterAll(() => rmSync(base, { recursive: true, force: true }));

function put(path: string, text: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function skill(root: string, folder: string, header: string, body = "Do the thing.") {
  put(join(root, folder, "SKILL.md"), `---\n${header}\n---\n${body}\n`);
}

// A fake home and a workspace beside it, each with both skill roots.
function setup(name: string) {
  const home = join(base, name, "home");
  const workspace = join(base, name, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  return {
    home,
    workspace,
    homeClaude: join(home, ".claude", "skills"),
    homeAgents: join(home, ".agents", "skills"),
    claude: join(workspace, ".claude", "skills"),
    agents: join(workspace, ".agents", "skills"),
  };
}

test("each root's skills are pinned with their folder, hash and whether the model may load them", () => {
  const roots = setup("basic");
  skill(roots.claude, "greet", "name: greet\ndescription: Use when the owner asks to be greeted");
  skill(roots.homeAgents, "solo", "description: Only the owner starts it\ndisable-model-invocation: true");
  const { skills, skipped } = scanSkills(roots.home, roots.workspace);
  const text = "---\nname: greet\ndescription: Use when the owner asks to be greeted\n---\nDo the thing.\n";
  expect(skills).toEqual([
    { name: "solo", description: "Only the owner starts it", source: "home", path: join(roots.homeAgents, "solo"), hash: expect.any(String), modelInvocable: false },
    {
      name: "greet",
      description: "Use when the owner asks to be greeted",
      source: "workspace",
      path: join(roots.claude, "greet"),
      hash: createHash("sha256").update(text).digest("hex"),
      modelInvocable: true,
    },
  ]);
  expect(skipped).toEqual([]);
});

test("home beats the workspace and .claude beats .agents, the losers reported as shadowed", () => {
  const roots = setup("precedence");
  skill(roots.homeClaude, "a", "name: same\ndescription: home claude");
  skill(roots.homeAgents, "b", "name: same\ndescription: home agents");
  skill(roots.claude, "c", "name: same\ndescription: workspace claude");
  skill(roots.claude, "d", "name: both\ndescription: workspace claude");
  skill(roots.agents, "e", "name: both\ndescription: workspace agents");
  const { skills, skipped } = scanSkills(roots.home, roots.workspace);
  expect(skills.map((each) => [each.name, each.description])).toEqual([
    ["same", "home claude"],
    ["both", "workspace claude"],
  ]);
  expect(skipped.map((each) => each.reason)).toEqual([
    `shadowed by same at ${join(roots.homeClaude, "a")}`,
    `shadowed by same at ${join(roots.homeClaude, "a")}`,
    `shadowed by both at ${join(roots.claude, "d")}`,
  ]);
});

test("synced, reserved names, a folder without SKILL.md, a big SKILL.md and a bad name are skipped with reasons", () => {
  const roots = setup("skips");
  skill(roots.homeClaude, "synced", "name: from-claude-ai");
  skill(roots.homeClaude, "anthropic-skills:pdf", "name: pdf");
  mkdirSync(join(roots.homeClaude, "empty"), { recursive: true });
  put(join(roots.homeClaude, "big", "SKILL.md"), Buffer.alloc(300 * 1024, "a"));
  skill(roots.homeClaude, "bad", "name: -starts-with-a-dash");
  put(join(roots.homeClaude, "loose-file.md"), "not a folder");
  const { skills, skipped } = scanSkills(roots.home, roots.workspace);
  expect(skills).toEqual([]);
  expect(skipped.map((each) => each.reason).sort()).toEqual(
    [
      "Claude Code's synced claude.ai skills",
      "a name reserved for Anthropic's skills",
      "no SKILL.md",
      "its SKILL.md isn't a file of at most 256 KB",
      '"-starts-with-a-dash" isn\'t a valid skill name',
    ].sort(),
  );
});

test("a workspace skill that links outside the folder is skipped; a home skill linked in loads", () => {
  const roots = setup("links");
  const elsewhere = join(base, "links", "elsewhere");
  skill(elsewhere, "outside", "description: from outside");
  mkdirSync(roots.claude, { recursive: true });
  mkdirSync(roots.homeClaude, { recursive: true });
  symlinkSync(join(elsewhere, "outside"), join(roots.claude, "outside"));
  symlinkSync(join(elsewhere, "outside"), join(roots.homeClaude, "linked"));
  skill(roots.agents, "sneaky", "description: links its file");
  rmSync(join(roots.agents, "sneaky", "SKILL.md"));
  symlinkSync(join(elsewhere, "outside", "SKILL.md"), join(roots.agents, "sneaky", "SKILL.md"));
  const { skills, skipped } = scanSkills(roots.home, roots.workspace);
  expect(skills.map((each) => [each.name, each.source, each.path])).toEqual([["linked", "home", join(elsewhere, "outside")]]);
  expect(skipped.map((each) => each.reason)).toEqual(["it links outside the chat's folder", "its SKILL.md links outside its folder"]);
});

test("names fall back to the folder, descriptions to the first body line, cut at 1,536 characters without < or >", () => {
  const roots = setup("fields");
  put(join(roots.claude, "no-header", "SKILL.md"), "\n\n# Make <b>reports</b>\nMore.\n");
  skill(roots.claude, "long", `description: ${"x".repeat(1000)}\nwhen_to_use: |\n  ${"y".repeat(1000)}\n  <script>`);
  skill(roots.claude, "spaced", "name: Write Reports\ndescription: Spaces are allowed");
  const { skills } = scanSkills(roots.home, roots.workspace);
  const byName = new Map(skills.map((each) => [each.name, each.description]));
  expect(byName.get("no-header")).toBe("Make breports/b");
  const long = byName.get("long")!;
  expect(long.length).toBe(1536);
  expect(long).toStartWith(`${"x".repeat(1000)} ${"y".repeat(535)}`);
  expect(byName.get("Write Reports")).toBe("Spaces are allowed");
});

test("a workspace that is the home folder finds each skill once", () => {
  const roots = setup("same-folder");
  skill(roots.homeClaude, "greet", "description: hi");
  const { skills, skipped } = scanSkills(roots.home, roots.home);
  expect(skills.map((each) => [each.name, each.source])).toEqual([["greet", "home"]]);
  expect(skipped).toEqual([]);
});

test("at most 200 skills; the same folders pin the same list again", () => {
  const roots = setup("cap");
  for (let i = 0; i < 205; i++) skill(roots.agents, `s${String(i).padStart(3, "0")}`, `description: skill ${i}`);
  const first = scanSkills(roots.home, roots.workspace);
  expect(first.skills.length).toBe(200);
  expect(first.skipped.map((each) => each.reason)).toEqual(Array(5).fill("over the 200-skill cap"));
  expect(scanSkills(roots.home, roots.workspace)).toEqual(first);
});
