// doctor's lines for connectors (docs/spec/connectors.md, decision 12, package
// CNM): one per server, read from settings.json, credentials.json and the tool
// list the running desk last saw. doctor is its own process, so it never
// refreshes a token (only the running desk may: audit row CN-6), prints none,
// and sends no request to a server; the one lookup it makes is of a remote
// server's host name, to say whether the address is allowed. With --connectors
// each local server that is on is also started, which runs the owner's command.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Check } from "../cli/doctor.ts";
import { config } from "../config.ts";
import { scrubKey } from "../llm/endpoints.ts";
import { loadConnectorSwitches } from "../permissions/rules.ts";
import { type ConnectorServer, readSettings } from "../settings/file.ts";
import { notionFake } from "./index.ts";
import { createLocalServers } from "./local.ts";
import { checkConnectorUrl, NetRefused } from "./net.ts";
import { createConnectorStore } from "./store.ts";

const ADDRESS_TIMEOUT_MS = 3_000;
const START_TIMEOUT_MS = 30_000;

export type ConnectorCheckOptions = {
  home: string;
  deskPort?: number;
  // Only `desk doctor --connectors` asks for this. main.ts, a guard rail,
  // passes doctor no flags; parseArgs has already refused --connectors
  // anywhere but after doctor.
  start?: boolean;
  startTimeoutMs?: number;
  resolve?: (host: string) => Promise<string[]>;
  now?: number;
};

export async function checkConnectors(options: ConnectorCheckOptions): Promise<Check[]> {
  const servers = readSettings(join(options.home, "settings.json")).settings.connectors?.servers ?? [];
  const start = options.start ?? process.argv.includes("--connectors");
  const checks: Check[] = [];
  for (const server of servers) {
    if (server.on === false) {
      checks.push({ name: server.name, ok: true, detail: "off (turn on in Settings, Connectors)" });
      continue;
    }
    checks.push(server.kind === "local" ? checkLocal(server, options) : await checkRemote(server, options));
    if (server.kind === "local" && start) checks.push(await checkStart(server, options));
  }
  return checks;
}

// connector-tools.json is where the running desk keeps each tool as it last
// listed it, so its names are the server's tools when it was last asked.
function listedTools(home: string, server: ConnectorServer): string {
  try {
    const all: unknown = JSON.parse(readFileSync(join(home, "connector-tools.json"), "utf8"));
    const mine = (all as Record<string, unknown>)[server.id];
    if (typeof mine !== "object" || mine === null) return "no tools listed yet";
    const names = Object.keys(mine);
    const off = new Set(server.toolsOff ?? []);
    const on = names.filter((name) => !off.has(name)).length;
    return on === names.length ? `${names.length} tools` : `${on} of ${names.length} tools on`;
  } catch {
    return "no tools listed yet";
  }
}

// A broken permissions.json loosens nothing, as the running desk reads it.
function switchesOf(home: string, id: string) {
  try {
    return loadConnectorSwitches(join(home, "permissions.json"))[id] ?? {};
  } catch {
    return {};
  }
}

function checkLocal(server: ConnectorServer, options: ConnectorCheckOptions): Check {
  const network = switchesOf(options.home, server.id).network === true ? "network on" : "network off";
  return { name: server.name, ok: true, detail: `local, ${network}, ${listedTools(options.home, server)} when last started` };
}

async function checkRemote(server: ConnectorServer, options: ConnectorCheckOptions): Promise<Check> {
  const name = server.name;
  const url = server.url!;
  const isNotionFake = server.id === "notion" && url === notionFake(config.dev);
  const localAddress = switchesOf(options.home, server.id).localAddress === true || isNotionFake;
  try {
    const net = { localAddress, deskPort: options.deskPort ?? config.port, timeoutMs: ADDRESS_TIMEOUT_MS, resolve: options.resolve };
    await checkConnectorUrl(url, net);
  } catch (error) {
    if (!(error instanceof NetRefused)) {
      return { name, ok: true, detail: "its address can't be found just now", fix: "check the address in Settings, Connectors." };
    }
    // The refusal's words are "Refused: <why>. <what the owner may do>."
    const [why, ...advice] = error.message.replace(/^Refused: /, "refused, ").split(". ");
    const fix = advice.join(". ");
    return { name, ok: true, detail: why!.replace(/\.$/, ""), ...(fix ? { fix: fix.charAt(0).toLowerCase() + fix.slice(1) } : {}) };
  }
  const store = createConnectorStore({ home: options.home, context: () => ({ name, net: { localAddress, deskPort: 0 } }) });
  const saved = store.status(server.id);
  if (!saved.connected) {
    return { name, ok: true, detail: "not connected", fix: `connect ${name} in Settings, Connectors.` };
  }
  const who = saved.workspace ? ` (${saved.workspace})` : "";
  const tools = listedTools(options.home, server);
  if (saved.expiresAt === null) return { name, ok: true, detail: `connected${who}, ${tools}, the token has no expiry` };
  const msLeft = saved.expiresAt - (options.now ?? Date.now());
  // The running desk renews a token five minutes before it ends; doctor never does.
  if (msLeft <= 0) return { name, ok: true, detail: `connected${who}, ${tools}, the token has expired; desk renews it when it runs` };
  const hours = msLeft / 3_600_000;
  const left = hours >= 1 ? `${Math.round(hours)} h` : `${Math.max(1, Math.round(msLeft / 60_000))} min`;
  return { name, ok: true, detail: `connected${who}, ${tools}, token valid for ${left}` };
}

// The same start a chat's first call makes: through the sandbox, with the
// server's own secrets, and nothing but its tool list asked of it.
async function checkStart(server: ConnectorServer, options: ConnectorCheckOptions): Promise<Check> {
  const name = `${server.name} start`;
  const timeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
  const store = createConnectorStore({ home: options.home, context: () => ({ name: server.name, net: { localAddress: false, deskPort: 0 } }) });
  const local = createLocalServers({
    limits: () => ({ maxLocal: 1, idleMinutes: 1 }),
    loosened: (id) => switchesOf(options.home, id),
    secretEnv(id) {
      const saved = store.secretEnv(id);
      const wanted = server.secretEnv ?? [];
      return Object.fromEntries(wanted.filter((each) => saved[each] !== undefined).map((each) => [each, saved[each]!]));
    },
  });
  const began = performance.now();
  let timer: Timer | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`not ready in ${timeoutMs / 1000} s`)), timeoutMs);
  });
  try {
    const client = local.client({ id: server.id, name: server.name, command: server.command!, env: server.env });
    const listed = await Promise.race([client.listTools(), timedOut]);
    const seconds = (performance.now() - began) / 1000;
    return { name, ok: true, detail: `started, ${listed.tools.length} tools in ${seconds.toFixed(1)} s` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { name, ok: false, detail: scrubCutSecrets(message, store.secrets(server.id)) };
  } finally {
    clearTimeout(timer);
    local.stopAll();
  }
}

// local.ts cuts the server's last stderr line at a fixed length before this
// runs, so a secret that crosses the cut survives as a prefix that scrubKey no
// longer matches. The cut is always at the end, so a trailing prefix of a
// secret is dropped too.
function scrubCutSecrets(message: string, secrets: string[]): string {
  const scrubbed = secrets.reduce(scrubKey, message);
  const cutPrefixes = secrets.flatMap((secret) => [...secret].map((_, i) => secret.slice(0, i + 1)));
  const longest = cutPrefixes.filter((prefix) => scrubbed.endsWith(prefix)).sort((a, b) => b.length - a.length)[0];
  return longest ? `${scrubbed.slice(0, -longest.length)}[key]` : scrubbed;
}
