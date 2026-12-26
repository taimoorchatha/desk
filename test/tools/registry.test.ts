import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OUTPUT_CAP, builtinTools, capText, runTool, toApiTools } from "../../src/tools/registry.ts";
import { writeFileTool } from "../../src/tools/write-file.ts";
import type { ToolCtx, ToolDef, ToolResult } from "../../src/types.ts";

const ctx: ToolCtx = { workspace: "/", thread: "t1", signal: new AbortController().signal, seen: new Map() };

function fakeTool(name: string, run: () => Promise<ToolResult>): ToolDef<{ n: number }> {
  return {
    name,
    description: `the ${name} tool`,
    inputSchema: { type: "object", properties: { n: { type: "number" } } },
    parse(input) {
      const n = (input as { n?: unknown }).n;
      if (typeof n !== "number") throw new Error("n must be a number");
      return { n };
    },
    kind: "other",
    parallel: true,
    title: () => name,
    run,
  };
}

const fine = async () => ({ output: "fine" });
const ok = fakeTool("ok", fine);

test("toApiTools sorts by name and keeps a fixed shape", () => {
  const tools = toApiTools([fakeTool("b", fine), fakeTool("B", fine), fakeTool("a", fine)]);
  expect(tools.map((tool) => tool.name)).toEqual(["B", "a", "b"]);
  expect(JSON.stringify(tools[1])).toBe(
    '{"name":"a","description":"the a tool","input_schema":{"type":"object","properties":{"n":{"type":"number"}}}}',
  );
});

test("the built-in tools are exactly the six, the four peer tools, change_workspace, desk_help, skill, memory's three, the two child-chat tools, the browser's and needs_you, sorted by name", () => {
  const names = toApiTools(builtinTools).map((tool) => tool.name);
  const files = ["edit_file", "list_files", "read_file", "run_command", "search", "write_file"];
  const peers = ["ask_chat", "list_chats", "read_message", "send_to_chat"];
  const browser = ["navigate", "click", "type", "read", "screenshot", "tabs", "console", "network", "close", "save_download", "upload"].map((name) => `browser_${name}`);
  const memory = ["recall", "remember", "forget"];
  expect(names).toEqual([...files, ...peers, "change_workspace", "desk_help", "skill", ...memory, "start_chat", "read_chat", ...browser, "needs_you"].sort());
  for (const def of builtinTools) expect(def.parallel).toBe(def.kind === "read" || def.kind === "search");
});

test("a normal result is completed", async () => {
  expect(await runTool([ok], { name: "ok", input: { n: 1 } }, ctx)).toEqual({ status: "completed", output: "fine" });
});

test("an unknown tool is an error that lists the tools the model can use, sorted", async () => {
  const tools = [fakeTool("b", fine), fakeTool("a", fine)];
  const result = await runTool(tools, { name: "nope", input: {} }, ctx);
  expect(result).toEqual({ status: "error", output: "There is no tool named nope. The tools you can use: a, b." });
  const none = await runTool([], { name: "nope", input: {} }, ctx);
  expect(none.output).toBe("There is no tool named nope. The tools you can use: none.");
});

test("arguments that aren't a JSON object are quoted back, cut at 200 characters, and the tool never runs", async () => {
  let ran = false;
  const tool = fakeTool("t", async () => {
    ran = true;
    return { output: "" };
  });
  const raw = `{"n": ${"9".repeat(300)}`;
  const result = await runTool([tool], { name: "t", input: raw }, ctx);
  expect(result).toEqual({ status: "error", output: `The arguments for t weren't a JSON object: ${raw.slice(0, 200)}` });
  expect(result.output.length).toBeLessThan(260);
  for (const input of ["[1]", "", null, 5]) {
    expect((await runTool([tool], { name: "t", input }, ctx)).output).toStartWith("The arguments for t weren't a JSON object");
  }
  expect(ran).toBe(false);
});

test("the quoted arguments are cut without splitting an emoji", async () => {
  const tool = fakeTool("t", async () => ({ output: "" }));
  const raw = `{"n": "${"a".repeat(192)}\u{1F680}tail`;
  const result = await runTool([tool], { name: "t", input: raw }, ctx);
  expect(result.output.isWellFormed()).toBe(true);
});

test("a parse error is an error and the tool never runs", async () => {
  let ran = false;
  const tool = fakeTool("t", async () => {
    ran = true;
    return { output: "" };
  });
  const result = await runTool([tool], { name: "t", input: { n: "x" } }, ctx);
  expect(result).toEqual({ status: "error", output: "Invalid input for t: n must be a number" });
  expect(ran).toBe(false);
});

test("a thrown error or a returned isError is an error", async () => {
  const throws = fakeTool("t", () => Promise.reject(new Error("disk on fire")));
  expect(await runTool([throws], { name: "t", input: { n: 1 } }, ctx)).toEqual({ status: "error", output: "disk on fire" });
  const refuses = fakeTool("t", async () => ({ output: "refused", isError: true }));
  expect(await runTool([refuses], { name: "t", input: { n: 1 } }, ctx)).toEqual({ status: "error", output: "refused" });
});

test("output and every display string are capped, keeping head and tail", async () => {
  const long = "H" + "x".repeat(100_000) + "T";
  const tool = fakeTool("t", async () => ({ output: long, display: { type: "command", command: long, exitCode: 0 } }));
  const result = await runTool([tool], { name: "t", input: { n: 1 } }, ctx);
  expect(result.output.length).toBeLessThanOrEqual(OUTPUT_CAP);
  expect(result.output.startsWith("Hxxx")).toBe(true);
  expect(result.output.endsWith("xxxT")).toBe(true);
  expect(result.output).toContain("characters cut from the middle");
  expect(result.display).toEqual({ type: "command", command: result.output, exitCode: 0 });

  const files = fakeTool("f", async () => ({ output: "", display: { type: "files", paths: [long, "a.ts"] } }));
  const listed = await runTool([files], { name: "f", input: { n: 1 } }, ctx);
  expect(listed.display).toEqual({ type: "files", paths: [result.output, "a.ts"] });
});

function firstChangedLine(before: string, after: string): number {
  const was = before.split("\n");
  const now = after.split("\n");
  let same = 0;
  while (was[same] === now[same]) same++;
  return same;
}

// Cutting the whole file before and after in the middle, each on its own,
// made the diff show lines that were never changed. A trimmed diff starts 3
// lines before its first change, so the cut keeps that change.
test("a trimmed diff too long to keep whole is cut, still at its first change", async () => {
  const context = "c1\nc2\nc3\n";
  const before = context + "old line\n".repeat(5000);
  const after = context + "new line\n".repeat(5000);
  const diff = fakeTool("d", async () => ({ output: "Wrote p", display: { type: "diff", path: "p", before, after, line: 500 } }));
  const { display } = await runTool([diff], { name: "d", input: { n: 1 } }, ctx);
  if (display?.type !== "diff") throw new Error("expected a diff display");
  expect(display.line).toBe(500);
  expect(display.before).toContain("characters cut from the middle");
  expect(display.after).toContain("characters cut from the middle");
  expect(display.after.length).toBeLessThanOrEqual(OUTPUT_CAP);
  expect(firstChangedLine(display.before, display.after)).toBe(3);
});

test("a diff whose cut would fall before its first change is left out", async () => {
  const context = `${"c".repeat(20_000)}\n`;
  const before = context + "old line\n".repeat(5000);
  const after = context + "new line\n".repeat(5000);
  const diff = fakeTool("d", async () => ({ output: "Wrote p", display: { type: "diff", path: "p", before, after, line: 5 } }));
  expect(await runTool([diff], { name: "d", input: { n: 1 } }, ctx)).toEqual({ status: "completed", output: "Wrote p" });
  const small = fakeTool("d", async () => ({ output: "Wrote p", display: { type: "diff", path: "p", before: "a", after: "b", line: 5 } }));
  const kept = await runTool([small], { name: "d", input: { n: 1 } }, ctx);
  expect(kept.display).toEqual({ type: "diff", path: "p", before: "a", after: "b", line: 5 });
});

test("write_file creating a file over the cap still shows its start and end", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-registry-")));
  const content = Array.from({ length: 800 }, (_, i) => `line ${i + 1} ${"x".repeat(45)}`).join("\n");
  expect(content.length).toBeGreaterThan(OUTPUT_CAP);
  const result = await runTool([writeFileTool], { name: "write_file", input: { path: "new.ts", content } }, { ...ctx, workspace });
  rmSync(workspace, { recursive: true, force: true });
  if (result.display?.type !== "diff") throw new Error("expected a diff display");
  expect(result.display.line).toBe(1);
  expect(result.display.before).toBe("");
  expect(result.display.after.startsWith("line 1 x")).toBe(true);
  expect(result.display.after.endsWith(`line 800 ${"x".repeat(45)}`)).toBe(true);
  expect(result.display.after).toContain("characters cut from the middle");
});

// Every cut point near the head's and the tail's edge: a lone half of an
// emoji would stay in the chat's history for good.
test("a cut through an emoji leaves well-formed text, at the head and the tail", () => {
  for (let at = 14_900; at < 15_100; at++) {
    const head = "a".repeat(at) + "😀" + "b".repeat(OUTPUT_CAP);
    const tail = "b".repeat(OUTPUT_CAP) + "😀" + "a".repeat(at);
    expect(capText(head).isWellFormed()).toBe(true);
    expect(capText(tail).isWellFormed()).toBe(true);
  }
});
