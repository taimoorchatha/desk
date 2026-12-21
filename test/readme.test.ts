import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { HELP } from "../src/cli/args.ts";

const checkout = resolve(import.meta.dir, "..");
const readme = readFileSync(join(checkout, "README.md"), "utf8");
const argsSource = readFileSync(join(checkout, "src/cli/args.ts"), "utf8");
const guides = ["docs/guide/install.md", "docs/guide/using.md", "docs/guide/safety.md", "docs/guide/remote.md"];

// From "## Commands" to the next "## " heading: the CLI table and the in-app tables.
function commandsSection(): string {
  const start = readme.indexOf("\n## Commands\n");
  const end = readme.indexOf("\n## ", start + 1);
  return readme.slice(start, end);
}

// Each backticked `desk ...` cell of the Commands table, as written.
function deskCells(): string[] {
  return [...commandsSection().matchAll(/`(desk[^`]*)`/g)].map((match) => match[1]!);
}

// The words a user types, with placeholders such as NAME or [PATH] dropped.
function typedWords(text: string): string {
  return text.split(" ").filter((word) => /^[a-z][a-z-]*$/.test(word)).join(" ");
}

// HELP's "Commands:" lines put the command in columns 2 to 20 and the
// description after; a line starting deeper is a continuation.
function helpCommands(): string[] {
  const block = HELP.split("Commands:\n")[1]!.split("\n\n")[0]!;
  const commands: string[] = [];
  for (const line of block.split("\n")) {
    const isContinuation = line[2] === " ";
    if (isContinuation) continue;
    const typed = typedWords(line.slice(2, 21).trim());
    if (typed) commands.push(typed);
  }
  return commands;
}

// The README's Commands table is a stranger's list of what desk can do, so it
// must name every command the CLI has, as HELP lists it.
test("README's Commands table names every command in desk --help", () => {
  const commands = helpCommands();
  const cells = deskCells();
  // Exact words, counted: HELP lists import twice (the list and SOURCE [PATH]),
  // so a prefix match would let either row go missing.
  const rows = cells.map((cell) => typedWords(cell.replace(/^desk ?/, "")));
  const count = (list: string[], command: string) => list.filter((each) => each === command).length;
  const missing = commands.filter((command) => count(rows, command) < count(commands, command));
  expect(commands).toContain("service install");
  expect(commands).toContain("remote add");
  expect(missing).toEqual([]);
});

// Read from the parser too, so a command added there but left out of HELP
// still fails here. browser-host is left out: only desk runs it (args.ts).
test("README's Commands table names every word and flag the parser takes", () => {
  const words = [...argsSource.matchAll(/(?<![.\w])(?:arg|action|verb) === "([a-z][a-z-]*)"/g)].map((match) => match[1]!);
  const userWords = [...new Set(words)].filter((word) => word !== "browser-host");
  const typed = new Set(deskCells().flatMap((cell) => cell.split(" ")));
  expect(userWords.filter((word) => !typed.has(word))).toEqual([]);

  const flags = [...new Set([...argsSource.matchAll(/"(--[a-z-]+)"/g)].map((match) => match[1]!))];
  const section = commandsSection();
  expect(flags.length).toBeGreaterThan(10);
  expect(flags.filter((flag) => !section.includes(flag))).toEqual([]);
});

// Each bullet once claimed more than desk does; the guides and SECURITY.md
// carry the limits, and the front page must not drop them.
test("README's Features list keeps the limits the guides and SECURITY.md give", () => {
  const bullet = (name: string) => readme.split("\n").find((line) => line.startsWith(`- **${name}`)) ?? "";
  // Only a child the model starts is held to its parent; yours gets its own YOLO.
  expect(bullet("Chats under chats")).toContain("a child the model starts can never do more");
  // Agent chats' commands have the network and write the agent's session folders.
  expect(bullet("Agent programs")).toContain("have the network");
  expect(bullet("Agent programs")).toContain("SECURITY.md");
  expect(bullet("OS sandbox")).toContain("its own temp folder");
  // guard-rails, env-files, yolo, terminal, settings and threads can't be turned off there.
  expect(bullet("Everything is a package")).not.toContain("any feature off");
});

// GitHub's heading anchors: lower case, punctuation dropped, spaces as hyphens.
function anchorsOf(markdown: string): Set<string> {
  const headings = [...markdown.matchAll(/^#+ (.+)$/gm)].map((match) => match[1]!);
  const slugs = headings.map((heading) => heading.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-"));
  return new Set(slugs);
}

// The README is short because its detail lives in the guides, so a broken link
// there loses the reader the detail.
test("every relative link in README and the guides reaches a file and heading", () => {
  const broken: string[] = [];
  for (const file of ["README.md", ...guides]) {
    const text = readFileSync(join(checkout, file), "utf8");
    const links = [...text.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]!);
    const relative = links.filter((link) => !link.startsWith("http"));
    for (const link of relative) {
      const [path, anchor] = link.split("#");
      const target = path ? resolve(dirname(join(checkout, file)), path) : join(checkout, file);
      if (!existsSync(target)) {
        broken.push(`${file}: ${link}`);
        continue;
      }
      if (anchor && !anchorsOf(readFileSync(target, "utf8")).has(anchor)) broken.push(`${file}: ${link}`);
    }
  }
  expect(broken).toEqual([]);
});
