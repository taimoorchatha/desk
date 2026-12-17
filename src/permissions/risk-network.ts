// YOLO's network rules (docs/spec/yolo.md, "What it flags"): what a command
// given the network can do that rewind can't undo. riskOf tries them like the
// local rules, at the segment's programs, and only when the call has network.
import type { Rule } from "./risk.ts";

const isBuilt = (text: string) => /[$`]/.test(text);
// One-letter flags come bundled (`-fu`), so a letter is looked for in all of them at once.
const shortFlags = (args: string[]) => args.filter((arg) => /^-[A-Za-z]/.test(arg)).join("");

// The words that aren't options, in order. An option's value counts as one,
// unless its option is in `valueOptions`.
function operandsOf(args: string[], valueOptions: string[] = []): string[] {
  const operands: string[] = [];
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (valueOptions.includes(arg)) {
      at++;
      continue;
    }
    if (!arg.startsWith("-")) operands.push(arg);
  }
  return operands;
}

// The operands after the first of `actions`, or undefined if none is among the
// first three operands: an option's value may come first (`kubectl -n prod apply`).
function afterAction(args: string[], actions: string[], valueOptions: string[] = []): string[] | undefined {
  const operands = operandsOf(args, valueOptions);
  const at = operands.slice(0, 3).findIndex((word) => actions.includes(word));
  return at === -1 ? undefined : operands.slice(at + 1);
}

// The method of `-X POST`, `-XPOST`, `--request POST` or `--request=POST`.
function methodOf(args: string[], short: string, long: string): string | undefined {
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (arg === short || arg === long) return args[at + 1]?.toUpperCase();
    if (arg.startsWith(`${long}=`)) return arg.slice(long.length + 1).toUpperCase();
    if (arg.startsWith(short)) return arg.slice(short.length).toUpperCase();
  }
  return undefined;
}

// N1. git's own options come before its command: `git -C app push`.
function pushes(args: string[]): string | undefined {
  const command = operandsOf(args, ["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);
  if (command[0] !== "push") return undefined;
  const rest = args.slice(args.indexOf("push") + 1);
  const forces = /[fd]/.test(shortFlags(rest)) || rest.some((arg) => /^--(force|mirror|delete|prune)/.test(arg));
  const rewritesRef = operandsOf(rest).some((ref) => ref.startsWith("+") || ref.startsWith(":"));
  if (forces || rewritesRef) return "rewrites or deletes history on a remote; rewind can't undo it";
  return "publishes commits to a remote; CI and others can run them, and rewind can't take them back";
}

// N2. `gh api` sends GET unless told a method, or given fields, which make it a POST.
const GH_READS = ["view", "list", "status", "diff", "checks"];
function ghChanges(args: string[]): boolean {
  const [group, action] = operandsOf(args);
  const hasFields = args.some((arg) => /^(-[fF]|--field|--raw-field|--input)/.test(arg));
  const apiMethod = methodOf(args, "-X", "--method") ?? (hasFields ? "POST" : "GET");
  if (group === "api") return apiMethod !== "GET";
  const command = action ?? group;
  return command !== undefined && !GH_READS.includes(command);
}

// A cloud CLI's reads start with describe, list or get. aws names a service,
// then the action.
const isRead = (word: string) => /^(describe|list|get)/.test(word);
const AWS_VALUES = ["--region", "--profile", "--output", "--endpoint-url", "--query"];
function awsChanges(args: string[]): boolean {
  const action = operandsOf(args, AWS_VALUES)[1];
  return action !== undefined && !isRead(action);
}

// gcloud and az nest groups (`gcloud compute instances list`), so any of the
// first three words may be the action.
function gcloudChanges(args: string[]): boolean {
  const words = operandsOf(args).slice(0, 3);
  return words.length > 0 && !words.some(isRead);
}

const DEPLOYS: [string, string[]][] = [
  ["npm", ["publish"]], ["pnpm", ["publish"]], ["yarn", ["publish"]], ["bun", ["publish"]], ["cargo", ["publish"]],
  ["gem", ["push"]], ["twine", ["upload"]], ["docker", ["push"]], ["terraform", ["apply", "destroy"]],
  ["pulumi", ["up", "destroy"]], ["cdk", ["deploy", "destroy"]], ["kubectl", ["apply", "create", "delete", "patch", "replace", "scale"]],
  ["helm", ["install", "upgrade", "uninstall"]], ["fly", ["deploy"]], ["flyctl", ["deploy"]], ["netlify", ["deploy"]],
];

// N3. curl sends a body with these options, and with any method but GET or HEAD.
function curlSends(args: string[]): boolean {
  const sendsBody = /[dFT]/.test(shortFlags(args)) || args.some((arg) => /^--(data|json|form|upload-file)/.test(arg));
  const method = methodOf(args, "-X", "--request");
  return sendsBody || (method !== undefined && method !== "GET" && method !== "HEAD");
}
const UPLOADERS = ["scp", "sftp", "ftp", "ssh", "telnet", "nc", "ncat", "netcat", "socat"];
// N4. A DNS name carries data too.
const REQUESTERS = ["curl", "wget", "http", "https", "dig", "nslookup", "host", "ping", "rsync", ...UPLOADERS];
const isUrl = (word: string) => /:\/\/|^[\w.-]+@[\w.-]+:/.test(word);

// N5. A name that isn't a local path is fetched from a registry; `-r` and
// `-c` name a file of packages the project already chose.
const PIP_FILES = ["-r", "--requirement", "-c", "--constraint"];
function installsNamed(names: string[] | undefined): string | undefined {
  const name = names?.find((word) => !/^[./~]/.test(word));
  return name === undefined ? undefined : `installs \`${name}\`, chosen by the model, and runs its install scripts`;
}
const INSTALLS: [string, string[]][] = [
  ["npm", ["install", "i", "add"]], ["pnpm", ["add"]], ["yarn", ["add"]], ["bun", ["add", "install", "i"]],
  ["cargo", ["add", "install"]], ["go", ["get", "install"]], ["gem", ["install"]],
];
// `python3 -m pip install x` is pip.
const pipArgs = (args: string[]) => (args[0] === "-m" && /^pip3?$/.test(args[1] ?? "") ? args.slice(2) : []);

const CHANGES = "changes something outside this machine; rewind can't undo it";
const SENDS = "sends data off this machine";
const BUILT = "puts text produced while it runs into a request";
const when = (isTrue: boolean, reason: string) => (isTrue ? reason : undefined);

export const NETWORK_RULES: Rule[] = [
  { id: "N1", programs: ["git"], why: pushes },
  ...DEPLOYS.map(([program, actions]): Rule => ({ id: "N2", programs: [program], why: (args) => when(afterAction(args, actions) !== undefined, CHANGES) })),
  { id: "N2", programs: ["vercel"], why: (args) => when(args.includes("--prod"), CHANGES) },
  { id: "N2", programs: ["gh"], why: (args) => when(ghChanges(args), CHANGES) },
  { id: "N2", programs: ["aws"], why: (args) => when(awsChanges(args), CHANGES) },
  { id: "N2", programs: ["gcloud", "az"], why: (args) => when(gcloudChanges(args), CHANGES) },
  { id: "N3", programs: ["curl"], why: (args) => when(curlSends(args), SENDS) },
  { id: "N3", programs: ["wget"], why: (args) => when(args.some((arg) => /^--(post-|method|body-)/.test(arg)), SENDS) },
  { id: "N3", programs: ["rsync"], why: (args) => when(operandsOf(args).some((arg) => arg.includes(":")), SENDS) },
  { id: "N3", programs: UPLOADERS, why: () => SENDS },
  { id: "N4", programs: REQUESTERS, why: (args) => when(args.some(isBuilt), BUILT) },
  { id: "N4", programs: ["git"], why: (args) => when(args.some(isUrl) && args.some(isBuilt), BUILT) },
  ...INSTALLS.map(([program, actions]): Rule => ({ id: "N5", programs: [program], why: (args) => installsNamed(afterAction(args, actions)) })),
  { id: "N5", programs: ["pip", "pip3"], why: (args) => installsNamed(afterAction(args, ["install"], PIP_FILES)) },
  { id: "N5", programs: ["uv"], why: (args) => installsNamed(afterAction(args, ["add", "install"], PIP_FILES)) },
  { id: "N5", programs: ["python", "python3"], why: (args) => installsNamed(afterAction(pipArgs(args), ["install"], PIP_FILES)) },
  { id: "N5", programs: ["npx", "bunx", "uvx"], why: (args) => installsNamed(operandsOf(args).slice(0, 1)) },
  { id: "N5", programs: ["pnpm"], why: (args) => installsNamed(afterAction(args, ["dlx"])?.slice(0, 1)) },
];
