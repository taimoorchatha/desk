// Which tool calls run, which wait for the owner, and which are refused.
// Rules apply in order and the last match wins: desk's own rows, then the
// owner's file, then the thread's "always" answers. Rules change only through
// the owner: by editing the file (a path no command or tool may write), or by
// answering an ask in the UI. No tool can add or change a rule.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { OutsideWorkspaceError, realish } from "../tools/paths.ts";
import type { EventData, PermissionEffect, PermissionRule, StoredEvent } from "../types.ts";

export const BUILTIN_RULES: PermissionRule[] = [
  { tool: "*", effect: "ask" },
  { tool: "read_file", effect: "allow" },
  { tool: "list_files", effect: "allow" },
  { tool: "search", effect: "allow" },
  // The sandbox policy keeps them inside the workspace and off protected files.
  { tool: "write_file", effect: "allow" },
  { tool: "edit_file", effect: "allow" },
  { tool: "run_command", effect: "allow" },
  { tool: "run_command", match: "network", effect: "ask" },
  // Chats talking to chats: crossing a workspace asks in the tools themselves.
  { tool: "list_chats", effect: "allow" },
  { tool: "read_message", effect: "allow" },
  { tool: "send_to_chat", effect: "allow" },
  { tool: "ask_chat", effect: "allow" },
  // The tool asks the owner itself, every time, never "Always". Without this
  // row the `*` row would put a generic card, with "Always", in front of it.
  { tool: "change_workspace", effect: "allow" },
];

// `resource` is what a rule's `match` is compared with (see resourceOf).
// `ignoreCase` is set for a path on a filesystem that ignores letter case.
export type PermissionCall = { tool: string; resource: string; ignoreCase?: boolean };

// A `*` matches any run of characters, slashes included. `\*` matches a
// star and `\\` a backslash, so a rule can name a resource exactly (see
// alwaysRule). Everything else is literal.
function globMatches(glob: string, text: string, ignoreCase: boolean): boolean {
  const literal = (char: string) => char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let pattern = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    const next = glob[i + 1];
    const isEscape = char === "\\" && (next === "*" || next === "\\");
    if (isEscape) {
      pattern += literal(next);
      i++;
      continue;
    }
    pattern += char === "*" ? ".*" : literal(char);
  }
  return new RegExp(`^${pattern}$`, ignoreCase ? "si" : "s").test(text);
}

// With no matching rule a call waits for the owner.
export function decide(rules: PermissionRule[], call: PermissionCall): PermissionEffect {
  let effect: PermissionEffect = "ask";
  for (const rule of rules) {
    const toolMatches = rule.tool === "*" || rule.tool === call.tool;
    const resourceMatches = rule.match === undefined || globMatches(rule.match, call.resource, call.ignoreCase === true);
    if (toolMatches && resourceMatches) effect = rule.effect;
  }
  return effect;
}

// The command line for run_command; otherwise the workspace-relative real
// path the call names, so a symlink or another letter case can't reach a
// file under a name no rule matches. The input is the model's, not yet
// parsed, so every field is checked before it is used.
export function resourceOf(tool: string, input: unknown, workspace: string): string {
  const fields = fieldsOf(input);
  if (tool === "run_command") return typeof fields.command === "string" ? fields.command : "";
  const path = typeof fields.path === "string" ? fields.path : ".";
  const given = resolve(workspace, path);
  try {
    return relative(realish(workspace), realish(given)) || ".";
  } catch (err) {
    // A symlink loop: the tool refuses that path anyway.
    if (!(err instanceof OutsideWorkspaceError)) throw err;
    return relative(workspace, given) || ".";
  }
}

// True when the workspace's filesystem ignores letter case, as macOS's does
// by default. There a folder the model creates as `SECRETS` is the owner's
// `secrets`, so path rules must match regardless of case. Found by asking for
// the workspace's own name with one letter's case flipped.
function ignoresCase(workspace: string): boolean {
  const name = basename(workspace);
  const at = name.search(/[a-z]/i);
  if (at === -1) return process.platform === "darwin";
  const letter = name[at]!;
  const flipped = letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase();
  return existsSync(join(dirname(workspace), name.slice(0, at) + flipped + name.slice(at + 1)));
}

function fieldsOf(input: unknown): Record<string, unknown> {
  return (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
}

// The thread's rules come from the owner's "always" answers, so they can turn
// an ask into an allow, but a deny from desk's rows or the owner's file stands.
export function decideWithThread(owner: PermissionRule[], thread: PermissionRule[], call: PermissionCall): PermissionEffect {
  const withoutThread = decide([...BUILTIN_RULES, ...owner], call);
  if (withoutThread === "deny") return "deny";
  return decide([...BUILTIN_RULES, ...owner, ...thread], call);
}

// The rule an "allow always" answer adds to the thread: this tool on exactly
// this resource. The model wrote the resource, so its stars and backslashes
// are escaped: a `*` in it would otherwise widen the rule to other calls. For
// a network ask that is {run_command, "network", allow}.
export function alwaysRule(call: PermissionCall): PermissionRule {
  const exact = call.resource.replace(/[\\*]/g, "\\$&");
  return { tool: call.tool, match: exact, effect: "allow" };
}

// What happens to a call. `summary` is what the owner is shown when it asks,
// and `asks` the resources no rule allows, which an "always" answer allows.
export type Verdict = { effect: PermissionEffect; summary: string; asks: string[] };

// A command that asks for network is checked as its command line and as
// "network", so turning network on can't get past a rule on the command: a
// deny on either refuses it, and it runs unasked only when both are allowed.
export function check(owner: PermissionRule[], thread: PermissionRule[], tool: string, input: unknown, workspace: string): Verdict {
  const summary = resourceOf(tool, input, workspace);
  const wantsNetwork = tool === "run_command" && fieldsOf(input).network === true;
  const resources = wantsNetwork ? [summary, "network"] : [summary];
  const ignoreCase = tool !== "run_command" && ignoresCase(workspace);
  const effects = resources.map((resource) => decideWithThread(owner, thread, { tool, resource, ignoreCase }));
  const asks = resources.filter((_, index) => effects[index] === "ask");
  if (effects.includes("deny")) return { effect: "deny", summary, asks };
  if (asks.length > 0) return { effect: "ask", summary, asks };
  return { effect: "allow", summary, asks };
}

export function threadRules(events: StoredEvent[]): PermissionRule[] {
  const rules = events.filter((event) => event.type === "perm.rule");
  return rules.map((event) => (event.data as EventData["perm.rule"]).rule);
}

// "Work requested by another chat": "ask" runs it in peer mode; "own_rules"
// lets a chat act on a message from its own workspace under its own rules,
// as if the owner had asked.
export type PeerMode = "ask" | "own_rules";
const peerMode = z.enum(["ask", "own_rules"]);

// `rules` is required: zod drops unknown keys, so a misspelt one would
// otherwise load as no rules and silently drop a deny.
const rulesFile = z.object({
  rules: z.array(
    z.object({
      tool: z.string().min(1),
      match: z.string().optional(),
      effect: z.enum(["allow", "ask", "deny"]),
    }),
  ),
  // The global setting, and each workspace's own, by real path.
  peers: z.object({ mode: peerMode.optional(), workspaces: z.record(z.string(), peerMode).optional() }).optional(),
  // Workspaces, by real path, whose .env files tools and commands may read.
  // Off unless the owner sets it here or in Settings (docs/principles.md 6).
  readEnvFiles: z.record(z.string(), z.boolean()).optional(),
});

// The owner's rules, `{"rules": [...]}`. A missing file means none. A broken
// one throws rather than being skipped, because skipping could drop a deny.
export function loadRules(file: string): PermissionRule[] {
  return readOwnerFile(file).rules;
}

// A workspace's own setting wins over the global one; "ask" by default.
export function loadPeerMode(file: string, workspace: string): PeerMode {
  const peers = readOwnerFile(file).peers;
  return peers?.workspaces?.[workspace] ?? peers?.mode ?? "ask";
}

// The setting as Settings shows it: the global mode and each workspace's own.
export function loadPeerSetting(file: string): { mode: PeerMode; workspaces: Record<string, PeerMode> } {
  const peers = readOwnerFile(file).peers;
  return { mode: peers?.mode ?? "ask", workspaces: peers?.workspaces ?? {} };
}

// Each workspace's readEnvFiles switch, as Settings shows it.
export function loadEnvFileSwitches(file: string): Record<string, boolean> {
  return readOwnerFile(file).readEnvFiles ?? {};
}

// A broken file hides .env files rather than stopping a reply: that is the
// safe side, and the owner sees the error in Settings.
export function envFilesReadable(file: string, workspace: string): boolean {
  try {
    return loadEnvFileSwitches(file)[workspace] === true;
  } catch {
    return false;
  }
}

function readOwnerFile(file: string): z.infer<typeof rulesFile> {
  if (!existsSync(file)) return { rules: [] };
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = rulesFile.safeParse(json);
  if (!parsed.success) throw new Error(`${file} is not a valid rules file: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
