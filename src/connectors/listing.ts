// One server's tools/list as desk keeps it (docs/spec/connectors.md,
// decision 4, package CNK): pure, so the manager in index.ts only fetches
// and stores.
import { createHash } from "node:crypto";
import type { ConnectorServer } from "../settings/file.ts";
import { type BoundTool, boundTools, type LeftOut } from "./tools.ts";

// A tool's text as the server listed it: what the owner accepted, or sees now.
export type ToolText = { description: string; inputSchema: unknown };

// Names one text, so Accept can say which text the owner saw.
export function textHash(text: ToolText): string {
  return createHash("sha256").update(JSON.stringify(text)).digest("hex");
}

// What desk keeps of a listing: the tools that passed every bound, what was
// left out and why, and each kept tool's text as the server listed it.
// Results are scrubbed of desk's sign-in, but a listing is kept and shown and
// pinned, so a tool that echoes one is left out, its name unquoted.
export function keptTools(server: ConnectorServer, listed: Record<string, unknown>[], secrets: string[]) {
  // A JSON-escaped needle finds a secret inside any string of a stringified value.
  const needles = secrets.map((secret) => JSON.stringify(secret).slice(1, -1));
  const holdsSecret = (value: unknown) => {
    const json = JSON.stringify(value);
    return needles.some((needle) => json.includes(needle));
  };
  const hidden: LeftOut = { mcpName: "", reason: "it holds desk's sign-in for this server" };
  const leftOut: LeftOut[] = [];
  // A name listed twice keeps its first entry, so the text desk shows,
  // checks for changes and keeps is the text it pins, never a decoy's.
  const firsts = new Map<string, Record<string, unknown>>();
  for (const raw of listed) {
    const name = typeof raw.name === "string" ? raw.name : "";
    if (holdsSecret(name)) leftOut.push(hidden);
    else if (!firsts.has(name)) firsts.set(name, raw);
    else leftOut.push({ mcpName: name.slice(0, 200).toWellFormed(), reason: "its name is listed twice" });
  }
  // Bounded first: only then is a schema safe to stringify.
  const bound = boundTools(server, [...firsts.values()]);
  for (const out of bound.leftOut) leftOut.push(holdsSecret(out) ? hidden : out);
  const tools: BoundTool[] = [];
  // Only the tools kept: one left out never reaches a chat, so its text isn't kept.
  const texts = new Map<string, ToolText>();
  for (const tool of bound.tools) {
    const raw = firsts.get(tool.pinned.mcpName)!;
    const text = { description: typeof raw.description === "string" ? raw.description : "", inputSchema: raw.inputSchema };
    if (holdsSecret([tool, text])) {
      leftOut.push(hidden);
      continue;
    }
    tools.push(tool);
    texts.set(tool.pinned.mcpName, text);
  }
  return { tools, leftOut, texts };
}
