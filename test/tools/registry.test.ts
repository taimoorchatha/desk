import { expect, test } from "bun:test";
import { OUTPUT_CAP, builtinTools, runTool, toApiTools } from "../../src/tools/registry.ts";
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

test("the built-in tools are exactly the six, the four peer tools and change_workspace, sorted by name", () => {
  const names = toApiTools(builtinTools).map((tool) => tool.name);
  const files = ["edit_file", "list_files", "read_file", "run_command", "search", "write_file"];
  const peers = ["ask_chat", "list_chats", "read_message", "send_to_chat"];
  expect(names).toEqual([...files, ...peers, "change_workspace"].sort());
  for (const def of builtinTools) expect(def.parallel).toBe(def.kind === "read" || def.kind === "search");
});

test("a normal result is completed", async () => {
  expect(await runTool([ok], { name: "ok", input: { n: 1 } }, ctx)).toEqual({ status: "completed", output: "fine" });
});

test("an unknown tool is an error", async () => {
  expect(await runTool([ok], { name: "nope", input: {} }, ctx)).toEqual({ status: "error", output: "There is no tool named nope." });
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
  const tool = fakeTool("t", async () => ({ output: long, display: { type: "diff", path: "p", before: long, after: "short" } }));
  const result = await runTool([tool], { name: "t", input: { n: 1 } }, ctx);
  expect(result.output.length).toBeLessThanOrEqual(OUTPUT_CAP);
  expect(result.output.startsWith("Hxxx")).toBe(true);
  expect(result.output.endsWith("xxxT")).toBe(true);
  expect(result.output).toContain("characters cut from the middle");
  expect(result.display).toEqual({ type: "diff", path: "p", before: result.output, after: "short" });

  const files = fakeTool("f", async () => ({ output: "", display: { type: "files", paths: [long, "a.ts"] } }));
  const listed = await runTool([files], { name: "f", input: { n: 1 } }, ctx);
  expect(listed.display).toEqual({ type: "files", paths: [result.output, "a.ts"] });
});
