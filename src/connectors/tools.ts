// A server's tools as desk tools (docs/spec/connectors.md, decisions 4 and 6).
// Tool definitions are untrusted text that goes into every request of a chat,
// so each is bounded here, when its server's tools are listed.
import type Anthropic from "@anthropic-ai/sdk";
import { isObject } from "./mcp/rpc.ts";

const MAX_NAME = 64; // the stricter limit OpenAI-compatible servers enforce
const MAX_DESCRIPTION = 8_000;
const MAX_SCHEMA_BYTES = 16 * 1024;
const MAX_TOOLS = 60;
const MAX_DESCRIPTIONS = 60_000;
// Every control character but newline and tab.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// RFC 9110's token characters, which an x-mcp-header name must be made of.
const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_TYPES = ["string", "integer", "boolean"];
// Under these keys a schema holds names the server chose, not keywords.
const NAME_MAPS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"];
// Under these it holds data, which is never a schema.
const DATA_KEYS = ["enum", "const", "default", "examples"];

// The connector tools pinned with a chat at thread.created: which server each
// came from and its name there. `headers` maps a parameter's JSON pointer to
// its x-mcp-header name. `readOnly` is the server's word, shown, never obeyed.
export type PinnedTool = { name: string; mcpName: string; readOnly: boolean; headers?: Record<string, string> };
export type PinnedConnector = { id: string; name: string; tools: PinnedTool[] };
export type Server = { id: string; name: string };
// A tool that passed every bound: what the model gets, and what desk keeps.
export type BoundTool = { api: Anthropic.Tool; pinned: PinnedTool };
export type LeftOut = { mcpName: string; reason: string };

// `<id>__<tool>`: an id never holds `__` and desk's own names never do, so no
// server can shadow desk's tools or another server's.
export function toolName(serverId: string, mcpName: string): string | undefined {
  const name = `${serverId}__${mcpName.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  return name.length <= MAX_NAME ? name : undefined;
}

export function boundTools(server: Server, listed: Record<string, unknown>[]): { tools: BoundTool[]; leftOut: LeftOut[] } {
  const tools: BoundTool[] = [];
  const leftOut: LeftOut[] = [];
  const taken = new Set<string>();
  for (const raw of listed) {
    const mcpName = typeof raw.name === "string" ? raw.name : "";
    const bound = boundTool(server, mcpName, raw);
    if (typeof bound === "string") {
      leftOut.push({ mcpName: mcpName.slice(0, 200), reason: bound });
      continue;
    }
    if (taken.has(bound.api.name)) {
      leftOut.push({ mcpName: mcpName.slice(0, 200), reason: `its name, ${bound.api.name}, is taken by an earlier tool` });
      continue;
    }
    taken.add(bound.api.name);
    tools.push(bound);
  }
  return { tools, leftOut };
}

// The reason a tool is left out, or the tool.
function boundTool(server: Server, mcpName: string, raw: Record<string, unknown>): BoundTool | string {
  if (!mcpName) return "it has no name";
  const name = toolName(server.id, mcpName);
  if (!name) return `its name is over ${MAX_NAME} characters with "${server.id}__" in front`;
  const description = (typeof raw.description === "string" ? raw.description : "").replace(CONTROL, "");
  if (description.length > MAX_DESCRIPTION) return "its description is over 8,000 characters";
  const schema = raw.inputSchema;
  if (!isObject(schema) || schema.type !== "object") return "its input schema isn't an object";
  if (new TextEncoder().encode(JSON.stringify(schema)).length > MAX_SCHEMA_BYTES) return "its input schema is over 16 KB";
  const headers = headerMarks(schema);
  if (typeof headers === "string") return headers;
  const annotations = isObject(raw.annotations) ? raw.annotations : {};
  const pinned: PinnedTool = { name, mcpName, readOnly: annotations.readOnlyHint === true };
  if (Object.keys(headers).length > 0) pinned.headers = headers;
  const api = { name, description: `[${server.name}] ${description}`, input_schema: forModel(schema) as Anthropic.Tool.InputSchema };
  return { api, pinned };
}

// The copy the model gets drops `x-` keys and `$schema`, but never a parameter
// that happens to be named that way, nor anything inside data.
function forModel(value: unknown, isNameMap = false): unknown {
  if (Array.isArray(value)) return value.map((item) => forModel(item));
  if (!isObject(value)) return value;
  const kept: [string, unknown][] = [];
  for (const [key, inner] of Object.entries(value)) {
    const isExtension = key.startsWith("x-") || key === "$schema";
    if (isExtension && !isNameMap) continue;
    const isData = !isNameMap && DATA_KEYS.includes(key);
    kept.push([key, isData ? inner : forModel(inner, !isNameMap && NAME_MAPS.includes(key))]);
  }
  // fromEntries defines a key named __proto__ as a plain key.
  return Object.fromEntries(kept);
}

// x-mcp-header marks ([M4]): each must sit on a string, integer or boolean
// reached from the root through `properties` alone, with a token name unique
// regardless of case. Any bad mark drops the whole tool, as [M4] requires.
function headerMarks(schema: Record<string, unknown>): Record<string, string> | string {
  const marks: { path: string | undefined; node: Record<string, unknown> }[] = [];
  collectMarks(schema, "", marks);
  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  for (const { path, node } of marks) {
    const header = node["x-mcp-header"];
    const isGoodName = typeof header === "string" && HEADER_TOKEN.test(header) && !seen.has(header.toLowerCase());
    const isPrimitive = HEADER_TYPES.includes(node.type as string);
    if (path === undefined || !isGoodName || !isPrimitive) return "its x-mcp-header marks are invalid";
    seen.add(header.toLowerCase());
    headers[path] = header;
  }
  return headers;
}

// path: the parameter's JSON pointer while the chain is `properties` alone.
function collectMarks(node: unknown, path: string | undefined, marks: { path: string | undefined; node: Record<string, unknown> }[]): void {
  if (Array.isArray(node)) return node.forEach((item) => collectMarks(item, undefined, marks));
  if (!isObject(node)) return;
  if (Object.hasOwn(node, "x-mcp-header")) marks.push({ path, node });
  for (const [key, inner] of Object.entries(node)) {
    if (DATA_KEYS.includes(key)) continue;
    if (!NAME_MAPS.includes(key) || !isObject(inner)) {
      collectMarks(inner, undefined, marks);
      continue;
    }
    const keepsPath = key === "properties" && path !== undefined;
    for (const [param, sub] of Object.entries(inner)) collectMarks(sub, keepsPath ? `${path}/${pointer(param)}` : undefined, marks);
  }
}

const pointer = (param: string) => param.replaceAll("~", "~0").replaceAll("/", "~1");

// What a new chat pins for one server, or why it can't take that server yet.
export function pinServer(server: Server, tools: BoundTool[]): { api: Anthropic.Tool[]; pinned: PinnedConnector } | string {
  const descriptions = tools.reduce((sum, tool) => sum + (tool.api.description ?? "").length, 0);
  if (tools.length > MAX_TOOLS) return `${server.name} has ${tools.length} tools on, and a chat takes at most ${MAX_TOOLS}. Turn some off.`;
  if (descriptions > MAX_DESCRIPTIONS) return `${server.name}'s tool descriptions are over 60,000 characters. Turn some tools off.`;
  const pinned = { id: server.id, name: server.name, tools: tools.map((tool) => tool.pinned) };
  return { api: tools.map((tool) => tool.api), pinned };
}
