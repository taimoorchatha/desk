// A browser call's card, its "Always" and peer mode, end to end on the reply
// loop (docs/spec/browser.md, GR-B4). The browser tools are stubs: nothing runs.
import { expect, test } from "bun:test";
import { redact } from "../../src/store/redact.ts";
import { threadEvents } from "../../src/store/events.ts";
import { builtinTools } from "../../src/tools/registry.ts";
import type { PermissionRule, ToolDef } from "../../src/types.ts";
import { peerDesk, readIt, workspaceDir } from "../peers/desk.ts";

const ran: string[] = [];
const stub = (name: string, example: ToolDef): ToolDef => ({ ...example, name, parse: (input) => input, run: async (input) => (ran.push(`${name} ${input.command ?? input.url}`), { output: "ok" }) });
const run = builtinTools.find((def) => def.name === "run_command")!;
const browser = ["browser_navigate", "browser_save_download", "browser_upload"].map((name) => stub(name, run));
const tools = [stub("run_command", run), ...browser, ...builtinTools.filter((def) => def.name !== "run_command")];
const open = (url: string) => ({ text: "", toolCalls: [{ name: "browser_navigate", input: { url } }] });
const curl = { text: "", toolCalls: [{ name: "run_command", input: { command: "curl x", network: true } }] };

// Chats a and b share a folder, so b may message a without a card.
function desk(owner: PermissionRule[] = []) {
  ran.length = 0;
  const d = peerDesk({ ownerRules: () => owner }, tools);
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
  expect(ask).toMatchObject({ tool: "browser_navigate", summary: "https://example.com", asks: ["network"], reason: "The browser needs the network to open this page." });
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

test("redacting a browser call blanks its page everywhere, because the ask's reason names no page", async () => {
  const d = desk();
  const secret = "sk-test-123";
  d.script("a", open(`https://${secret}.example.com/x`), { text: "done" });
  d.say("a", "go");
  await d.until(() => d.events("a", "perm.asked").length === 1);
  d.replies().answer("a", d.events("a", "perm.asked")[0].askId, "deny");
  await d.allIdle("a");
  const started = threadEvents(d.db, "a").find((event) => event.type === "tool.started")!;
  redact(d.db, "node-a", d.clock, started, "leak");
  const [ask] = d.events("a", "perm.asked");
  expect(ask).toMatchObject({ summary: "[redacted]", reason: "The browser needs the network to open this page." });
  const nonTurn = threadEvents(d.db, "a").filter((event) => event.type !== "msg.assistant");
  expect(JSON.stringify(nonTurn)).not.toContain(secret);
});

test("an upload asks once, about each file, and Always is refused: a rule can't name the site", async () => {
  const d = desk();
  d.script("a", { text: "", toolCalls: [{ name: "browser_upload", input: { ref: "e1", paths: ["b.txt", "a.txt"] } }] }, { text: "done" });
  d.say("a", "go");
  await d.until(() => d.events("a", "perm.asked").length === 1);
  const [ask] = d.events("a", "perm.asked");
  expect(ask).toMatchObject({ tool: "browser_upload", summary: "a.txt\nb.txt", asks: ["a.txt", "b.txt"], once: true });
  expect(d.replies().answer("a", ask.askId, "allow_always")).toBe("once");
  d.replies().answer("a", ask.askId, "allow_once");
  await d.allIdle("a");
  expect(d.events("a", "perm.rule")).toEqual([]);
});

// Only a page opens the network: an upload's card must not read as a network grant.
test("an upload of two files, one named network, asks with the ordinary reason", async () => {
  const d = desk();
  d.script("a", { text: "", toolCalls: [{ name: "browser_upload", input: { ref: "e1", paths: ["notes.md", "network"] } }] }, { text: "done" });
  d.say("a", "go");
  await d.until(() => d.events("a", "perm.asked").length === 1);
  const [ask] = d.events("a", "perm.asked");
  expect(ask).toMatchObject({ tool: "browser_upload", summary: "network\nnotes.md", asks: ["network", "notes.md"], once: true });
  expect(ask.reason).toBe("No rule allows browser_upload here.");
  d.replies().answer("a", ask.askId, "allow_once");
  await d.allIdle("a");
});

// A path named "network" is a path: Always writes that tool's own rule on it,
// never the chat-wide network allow a page's card writes.
test.each([
  ["a download saved as network", { name: "browser_save_download", input: { download: "d1", path: "network" } }],
  ["a file: page named network", { name: "browser_navigate", input: { url: "file://WORKSPACE/network" } }],
])("%s keeps its own rule and the ordinary reason", async (_label, given) => {
  const d = desk([{ tool: given.name, effect: "ask" }]);
  const folder = workspaceDir();
  d.chat("c", folder);
  await Bun.write(`${folder}/network`, "<p>x</p>");
  const call = { name: given.name, input: JSON.parse(JSON.stringify(given.input).replace("WORKSPACE", folder)) };
  d.script("c", { text: "", toolCalls: [call] }, { text: "done" });
  d.say("c", "go");
  await d.until(() => d.events("c", "perm.asked").length === 1);
  const [ask] = d.events("c", "perm.asked");
  expect(ask).toMatchObject({ summary: "network", asks: ["network"], reason: `No rule allows ${given.name} here.` });
  expect(d.replies().answer("c", ask.askId, "allow_always")).toBe("answered");
  await d.allIdle("c");
  expect(d.events("c", "perm.rule")).toEqual([{ rule: { tool: given.name, match: "network", effect: "allow" } }]);
});
