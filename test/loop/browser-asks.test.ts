// A browser call's card, its "Always" and peer mode, end to end on the reply
// loop (docs/spec/browser.md, GR-B4). The browser tools are stubs: nothing runs.
import { expect, test } from "bun:test";
import { builtinTools } from "../../src/tools/registry.ts";
import type { ToolDef } from "../../src/types.ts";
import { peerDesk, readIt, workspaceDir } from "../peers/desk.ts";

const ran: string[] = [];
const stub = (name: string, example: ToolDef): ToolDef => ({ ...example, name, parse: (input) => input, run: async (input) => (ran.push(`${name} ${input.command ?? input.url}`), { output: "ok" }) });
const run = builtinTools.find((def) => def.name === "run_command")!;
const tools = [stub("run_command", run), stub("browser_navigate", run), ...builtinTools.filter((def) => def.name !== "run_command")];
const open = (url: string) => ({ text: "", toolCalls: [{ name: "browser_navigate", input: { url } }] });
const curl = { text: "", toolCalls: [{ name: "run_command", input: { command: "curl x", network: true } }] };

// Chats a and b share a folder, so b may message a without a card.
function desk() {
  ran.length = 0;
  const d = peerDesk({ ownerRules: () => [] }, tools);
  const folder = workspaceDir();
  d.chat("a", folder);
  d.chat("b", folder);
  return d;
}

test("a web page asks with the browser's reason, and Always writes the command's network rule, so a curl runs too", async () => {
  const d = desk();
  d.script("a", open("https://example.com/x"), curl, { text: "done" });
  d.say("a", "go");
  await d.until(() => d.events("a", "perm.asked").length === 1);
  const [ask] = d.events("a", "perm.asked");
  expect(ask).toMatchObject({ tool: "browser_navigate", summary: "https://example.com", asks: ["network"], reason: "The browser needs the network to open https://example.com." });
  expect(d.replies().answer("a", ask.askId, "allow_always")).toBe("answered");
  await d.allIdle("a");
  expect(d.events("a", "perm.rule")).toEqual([{ rule: { tool: "run_command", match: "network", effect: "allow" } }]);
  expect(ran).toEqual(["browser_navigate https://example.com/x", "run_command curl x"]);
  expect(d.events("a", "perm.asked")).toHaveLength(1);
});

test("work another chat asked for asks on a web page, and can only be allowed once", async () => {
  const d = desk();
  d.script("b", { text: "", toolCalls: [{ name: "send_to_chat", input: { chat: "a", text: "open it" } }] }, { text: "sent" });
  d.script("a", readIt, open("https://example.com"), { text: "done" });
  d.say("b", "ask A");
  await d.until(() => d.events("a", "perm.asked").length === 1);
  const [ask] = d.events("a", "perm.asked");
  expect(ask).toMatchObject({ tool: "browser_navigate", once: true, peer: { sender: "b" } });
  expect(d.replies().answer("a", ask.askId, "allow_always")).toBe("once");
  d.replies().answer("a", ask.askId, "allow_once");
  await d.allIdle("a", "b");
  expect(ran).toEqual(["browser_navigate https://example.com"]);
  expect(d.events("a", "perm.rule")).toEqual([]);
});
