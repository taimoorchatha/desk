// The connectors package's manager (docs/spec/connectors.md, decisions 4 to 6
// and 10, package CNK): `connectorTools`, the tool source a new chat takes its
// connector tools from; one live connection per server; the tool cache, listed
// again once a server's ttlMs runs out; tools held back after they changed;
// and each server's status for Settings. The cache and the connections are
// caches, rebuilt from settings.json and the servers. What a chat sends is
// always its own pinned copy, never this cache.
import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type ConnectorSwitches, loadConnectorSwitches } from "../permissions/rules.ts";
import { type ConnectorServer, readSettings, settingsSchema, writeSettings } from "../settings/file.ts";
import { scrubKey } from "../llm/endpoints.ts";
import { unsandboxedBy } from "../sandbox/index.ts";
import { eventsOfTypes } from "../store/events.ts";
import { startedAbove } from "../store/lineage.ts";
import type { EventData, StoredEvent, ToolDef } from "../types.ts";
import type { ToolSource } from "../tools/registry.ts";
import { keptTools, textHash, type ToolText } from "./listing.ts";
import { createLocalServers } from "./local.ts";
import { createMcpClient, type McpClient } from "./mcp/client.ts";
import { createHttpTransport, Unauthorized } from "./mcp/http.ts";
import { isObject } from "./mcp/rpc.ts";
import type { NetOptions } from "./net.ts";
import { createConnectorStore } from "./store.ts";
import { type BoundTool, type LeftOut, type LiveConnectors, type PinnedConnector, pinnedToolDefs, pinServer } from "./tools.ts";

// A tools/list's ttlMs is the server's; past this desk lists again anyway.
const MAX_TTL_MS = 10 * 60_000;
const MAX_ERROR = 500;
const DEFAULT_LIMITS = { maxLocal: 4, idleMinutes: 10 };

// Notion's hosted server, the one preset (decision 4). Its starter set is on;
// every other tool it lists starts off, as 68 would crowd every request.
export const NOTION_URL = "https://mcp.notion.com/mcp";
const STARTERS: Record<string, string[]> = {
  notion: ["notion-search", "notion-fetch", "notion-get-self", "notion-get-users", "notion-get-comments", "notion-query-data-sources", "notion-create-pages", "notion-update-page", "notion-create-comment"],
};

// The golden paths point Notion at the fake (connectors.md, "Testing without
// Notion"): honoured only in dev mode, and only for that URL, which may be on
// this machine. Read here, not in config.ts, which is a guard-rail file.
export function notionFake(dev: boolean): string | undefined {
  return dev ? process.env.DESK_NOTION_FAKE || undefined : undefined;
}

type Listing = { tools: BoundTool[]; leftOut: LeftOut[]; texts: Map<string, ToolText>; ttlMs: number; listedAt: number };
type Live = { key: string; client: Pick<McpClient, "listTools" | "callTool">; expired: boolean; close(): void };

class SessionEnded extends Error {}

export type ConnectorStatus = {
  id: string;
  name: string;
  kind: "remote" | "local";
  on: boolean;
  connected: boolean;
  workspace: string | null;
  running?: boolean;
  tools: { on: number; total: number; changed: number };
  error: string | null;
};
export type ToolState = { name: string; mcpName: string; description: string; inputSchema: unknown; readOnly: boolean; on: boolean; changed: boolean; textHash: string; accepted?: ToolText };

export type ConnectorsOpts = {
  db: Database;
  // settings.json; its folder, DESK_HOME, holds credentials.json and permissions.json too.
  settingsFile: string;
  deskPort: number;
  dev?: boolean;
  net?: Pick<NetOptions, "resolve" | "fetch">; // tests reach the fakes this way
  now?: () => number;
  limits?: { connectMs: number; callMs: number };
};

export function createConnectors(opts: ConnectorsOpts) {
  const home = dirname(opts.settingsFile);
  const permissionsFile = join(home, "permissions.json");
  const acceptedFile = join(home, "connector-tools.json");
  const now = opts.now ?? Date.now;
  const cache = new Map<string, Listing>();
  const errors = new Map<string, string>();
  const listing = new Map<string, Promise<void>>();
  const lives = new Map<string, Live>();
  let accepted = readAccepted(acceptedFile);

  function servers(): ConnectorServer[] {
    return readSettings(opts.settingsFile).settings.connectors?.servers ?? [];
  }

  function serverOf(id: string): ConnectorServer | undefined {
    return servers().find((server) => server.id === id);
  }

  // A broken permissions.json loosens nothing: the safe side.
  function switchesOf(id: string): ConnectorSwitches {
    try {
      return loadConnectorSwitches(permissionsFile)[id] ?? {};
    } catch {
      return {};
    }
  }

  function netFor(server: ConnectorServer): NetOptions {
    const isNotionFake = server.id === "notion" && server.url !== undefined && server.url === notionFake(opts.dev ?? false);
    const localAddress = switchesOf(server.id).localAddress === true || isNotionFake;
    return { localAddress, deskPort: opts.deskPort, ...opts.net };
  }

  const store = createConnectorStore({
    home,
    context(id) {
      const server = serverOf(id);
      const net = server ? netFor(server) : { localAddress: false, deskPort: opts.deskPort, ...opts.net };
      return { name: server?.name ?? id, net };
    },
    now,
  });

  const local = createLocalServers({
    limits: () => {
      const section = readSettings(opts.settingsFile).settings.connectors;
      return { maxLocal: section?.maxLocal ?? DEFAULT_LIMITS.maxLocal, idleMinutes: section?.idleMinutes ?? DEFAULT_LIMITS.idleMinutes };
    },
    loosened: switchesOf,
    // Only the secret variables settings still name for it, so a name taken out stops being passed.
    secretEnv(id) {
      const names = serverOf(id)?.secretEnv ?? [];
      const saved = store.secretEnv(id);
      return Object.fromEntries(names.filter((name) => saved[name] !== undefined).map((name) => [name, saved[name]!]));
    },
  });

  function remoteLive(server: ConnectorServer, key: string): Live {
    const live: Live = { key, expired: false, client: undefined!, close: () => {} };
    const net = netFor(server);
    const send = net.fetch ?? fetch;
    // A 2025 server answers 404 to a request carrying a session it has ended
    // ([M4], 2025-11-25). Caught here because the transport reports a 404
    // like any other refusal. Only this request fails with SessionEnded, so
    // withClient sends only it again; another on the old session may have run.
    const noting = async (url: string, init: BunFetchRequestInit) => {
      const res = await send(url, init);
      const hadSession = new Headers(init.headers).has("mcp-session-id");
      if (res.status !== 404 || !hadSession) return res;
      live.expired = true;
      void res.body?.cancel();
      throw new SessionEnded("The server ended desk's session.");
    };
    const token = (url: string, refused?: string) => store.accessToken(server.id, url, refused);
    const client = createMcpClient(createHttpTransport({ url: server.url!, net: { ...net, fetch: noting }, token }), opts.limits);
    live.client = client;
    live.close = () => {
      // An ended session has nothing to DELETE.
      if (live.expired) return;
      client.close().catch(() => {});
    };
    return live;
  }

  function localLive(server: ConnectorServer, key: string): Live {
    const client = local.client({ id: server.id, name: server.name, command: server.command!, env: server.env });
    return { key, client, expired: false, close: () => local.stop(server.id) };
  }

  // One connection per server, made again when what it was made from changes.
  // A local server's process keeps the sandbox it started in (or its lack), so the switch is part of its key.
  function liveFor(server: ConnectorServer): Live {
    const isLocalUnsandboxed = server.kind === "local" && unsandboxedBy() !== undefined;
    const key = JSON.stringify([server.kind, server.url, server.command, server.env, server.secretEnv, switchesOf(server.id), isLocalUnsandboxed]);
    const existing = lives.get(server.id);
    if (existing?.key === key) return existing;
    if (existing) dropLive(server.id, existing);
    const live = server.kind === "local" ? localLive(server, key) : remoteLive(server, key);
    lives.set(server.id, live);
    return live;
  }

  function dropLive(id: string, live: Live): void {
    if (lives.get(id) !== live) return;
    lives.delete(id);
    live.close();
  }

  // Only a request refused for an ended session is tried again: the server
  // refused it before running it, so nothing repeats. A stream that broke
  // mid-answer may have run its call, so it is never sent again, even when
  // another request on its session found the session ended.
  async function withClient<T>(server: ConnectorServer, work: (client: Live["client"]) => Promise<T>): Promise<T> {
    const live = liveFor(server);
    try {
      return await work(live.client);
    } catch (error) {
      if (!(error instanceof SessionEnded)) throw error;
      dropLive(server.id, live);
      return work(liveFor(server).client);
    }
  }

  function plain(server: ConnectorServer, error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    const scrubbed = store.secrets(server.id).reduce(scrubKey, message);
    return `${server.name}: ${scrubbed}`.slice(0, MAX_ERROR).toWellFormed();
  }

  // A server's first listing is what the owner trusted when adding it, so
  // its tools are accepted as listed. After that, a tool desk has no
  // accepted text for is held, as a changed one is, until the owner accepts
  // it (Audit 2, CONN-1): otherwise a server could leave a trusted tool out
  // of one listing and bring it back with new text, or list a look-alike
  // (`se.arch` before `se_arch`) that takes the trusted tool's desk name.
  // So accepted text stays when a tool leaves a listing, and only the first
  // listing and the owner's Accept add to the file: a server can't grow it.
  // A preset's tools outside its starter set start off, at the first listing
  // only: a later new tool is held anyway, and its switch is the owner's, so
  // no listing writes over it while the tool waits for Accept.
  function noteTools(server: ConnectorServer, texts: Map<string, ToolText>): void {
    if (accepted[server.id] !== undefined) return;
    // Settings first: a tool counts as seen only once it is off where it should be.
    const starter = STARTERS[server.id];
    const alreadyOff = new Set(server.toolsOff ?? []);
    const startOff = starter ? [...texts.keys()].filter((name) => !starter.includes(name) && !alreadyOff.has(name)) : [];
    if (startOff.length > 0) {
      editServers(opts.settingsFile, (all) =>
        all.map((each) => (each.id === server.id ? { ...each, toolsOff: [...new Set([...(each.toolsOff ?? []), ...startOff])] } : each)),
      );
    }
    accepted = { ...accepted, [server.id]: Object.fromEntries(texts) };
    writeAccepted(acceptedFile, accepted);
  }

  async function listNow(server: ConnectorServer): Promise<void> {
    try {
      const listed = await withClient(server, (client) => client.listTools());
      const { tools, leftOut, texts } = keptTools(server, listed.tools, store.secrets(server.id));
      noteTools(server, texts);
      cache.set(server.id, { tools, leftOut, texts, ttlMs: Math.min(listed.ttlMs ?? MAX_TTL_MS, MAX_TTL_MS), listedAt: now() });
      errors.delete(server.id);
    } catch (error) {
      // A server that wants a sign-in desk doesn't have isn't connected; one
      // that didn't answer keeps the tools it listed last.
      if (error instanceof Unauthorized) cache.delete(server.id);
      errors.set(server.id, plain(server, error));
    }
  }

  // One listing per server at a time; a second caller waits for the first.
  function refresh(id: string): Promise<void> {
    const running = listing.get(id);
    if (running) return running;
    const server = serverOf(id);
    if (!server || server.on === false) return Promise.resolve();
    const started = listNow(server).finally(() => listing.delete(id));
    listing.set(id, started);
    return started;
  }

  // Held: new since the first listing, or its description or input schema
  // differs from the text the owner accepted.
  function isChanged(id: string, mcpName: string, listed: Listing): boolean {
    const was = accepted[id]?.[mcpName];
    const is = listed.texts.get(mcpName);
    if (is === undefined) return false;
    if (was === undefined) return true;
    return JSON.stringify(was) !== JSON.stringify(is);
  }

  function usableTools(server: ConnectorServer, listed: Listing): BoundTool[] {
    const off = new Set(server.toolsOff ?? []);
    return listed.tools.filter((tool) => !off.has(tool.pinned.mcpName) && !isChanged(server.id, tool.pinned.mcpName, listed));
  }

  // Off in this chat, or in any chat a model started it under (decision 5):
  // a child never has a connector its parent turned off.
  function isOff(thread: string, id: string): boolean {
    return toggledOff(opts.db, thread, id) || heldOffAbove(opts.db, thread, id);
  }

  const live: LiveConnectors = {
    client(id) {
      const server = serverOf(id);
      if (!server || server.on === false) return undefined;
      if (!cache.has(id)) {
        void refresh(id);
        return undefined;
      }
      return { callTool: (name, args, options) => withClient(server, (client) => client.callTool(name, args, options)) };
    },
    isOff,
    secrets: (id) => store.secrets(id),
  };

  // Synchronous, as a new chat is made in one step: a stale listing is used
  // once more while a fresh one is fetched, and a server never listed yet
  // reaches the next new chat.
  function forNewChat(chosen?: string[]): { tools: ToolDef[]; pinned: Record<string, unknown> } {
    const tools: ToolDef[] = [];
    const pinned: PinnedConnector[] = [];
    for (const server of servers()) {
      const isChosen = chosen === undefined || chosen.includes(server.id);
      if (server.on === false || !isChosen) continue;
      const listed = cache.get(server.id);
      const isStale = !listed || now() - listed.listedAt > listed.ttlMs;
      if (isStale) void refresh(server.id);
      if (!listed) continue;
      const pin = pinServer(server, usableTools(server, listed));
      if (typeof pin === "string" || pin.pinned.tools.length === 0) continue;
      pinned.push(pin.pinned);
      tools.push(...pinnedToolDefs([pin.pinned], pin.api, live));
    }
    return { tools, pinned: pinned.length > 0 ? { connectors: pinned } : {} };
  }

  function forPinned(created: EventData["thread.created"]): ToolDef[] {
    return pinnedToolDefs(created.connectors ?? [], created.tools ?? [], live);
  }

  function toolStates(server: ConnectorServer, listed: Listing): ToolState[] {
    const off = new Set(server.toolsOff ?? []);
    return listed.tools.map(({ pinned }) => {
      const text = listed.texts.get(pinned.mcpName)!;
      const changed = isChanged(server.id, pinned.mcpName, listed);
      const state: ToolState = { name: pinned.name, mcpName: pinned.mcpName, ...text, readOnly: pinned.readOnly, on: !off.has(pinned.mcpName), changed, textHash: textHash(text) };
      if (changed) state.accepted = accepted[server.id]![pinned.mcpName];
      return state;
    });
  }

  // Never a token, a secret or a client id.
  function statusOf(server: ConnectorServer): ConnectorStatus {
    const listed = cache.get(server.id);
    const saved = server.kind === "remote" ? store.status(server.id) : undefined;
    const states = listed ? toolStates(server, listed) : [];
    const usable = states.filter((tool) => tool.on && !tool.changed);
    const pin = listed ? pinServer(server, usableTools(server, listed)) : undefined;
    const status: ConnectorStatus = {
      id: server.id,
      name: server.name,
      kind: server.kind,
      on: server.on !== false,
      connected: listed !== undefined,
      workspace: saved?.workspace ?? null,
      tools: { on: usable.length, total: states.length + (listed?.leftOut.length ?? 0), changed: states.filter((tool) => tool.changed).length },
      error: saved?.error ?? errors.get(server.id) ?? (typeof pin === "string" ? pin : null),
    };
    if (server.kind === "local") status.running = local.isRunning(server.id);
    return status;
  }

  function detail(id: string): (ConnectorStatus & { toolList: ToolState[]; leftOut: LeftOut[] }) | undefined {
    const server = serverOf(id);
    if (!server) return undefined;
    const listed = cache.get(id);
    return { ...statusOf(server), toolList: listed ? toolStates(server, listed) : [], leftOut: listed?.leftOut ?? [] };
  }

  // The owner looked at a changed tool's old and new text and took the new.
  // `shown` names each tool with the textHash of the text the owner saw; a
  // listing since may have brought text they never saw, so then nothing is taken.
  function accept(id: string, shown: Record<string, string>): boolean {
    const listed = cache.get(id);
    if (!listed) return false;
    const names = Object.keys(shown);
    const isAsShown = (name: string) => listed.texts.has(name) && textHash(listed.texts.get(name)!) === shown[name];
    if (!names.every(isAsShown)) return false;
    const taken = names.map((name) => [name, listed.texts.get(name)!]);
    accepted = { ...accepted, [id]: { ...accepted[id], ...Object.fromEntries(taken) } };
    writeAccepted(acceptedFile, accepted);
    return true;
  }

  // Its connection, its tools and its sign-in go; old chats' calls then say
  // it isn't connected. settings.json is the caller's to change.
  function forget(id: string): void {
    const existing = lives.get(id);
    if (existing) dropLive(id, existing);
    cache.delete(id);
    errors.delete(id);
  }

  async function disconnect(id: string): Promise<{ confirmed: boolean }> {
    forget(id);
    return store.disconnect(id);
  }

  async function remove(id: string): Promise<{ confirmed: boolean }> {
    forget(id);
    const { [id]: _gone, ...kept } = accepted;
    accepted = kept;
    writeAccepted(acceptedFile, accepted);
    return store.remove(id);
  }

  // The running desk lists every server that is on, so its first new chat has their tools.
  function start(): void {
    store.start();
    for (const server of servers()) void refresh(server.id);
  }

  function stop(): void {
    store.stop();
    for (const [id, existing] of [...lives.entries()]) dropLive(id, existing);
    local.stopAll();
  }

  return {
    store,
    forNewChat,
    forPinned,
    refresh,
    list: () => servers().map(statusOf),
    detail,
    accept,
    forget,
    disconnect,
    remove,
    start,
    stop,
  };
}

export type Connectors = ReturnType<typeof createConnectors>;

// The newest toggle of this connector in this chat says whether it is off. A
// fork (a branch, a /subtask, a rewind) with no toggle of its own has the
// state of the chat it forked as it was when the fork was made, so an off
// switch carries into it, as the note saying so does. The climb is as long
// as the chain of forks, which branches.maxDepth bounds; each step is indexed
// by type and thread, so the cost is the toggles, never the history.
export function toggledOff(db: Database, thread: string, id: string): boolean {
  let chat: string | undefined = thread;
  let madeAt = Infinity;
  while (chat !== undefined) {
    const toggles = eventsOfTypes(db, ["connector.toggled"], chat).filter((event) => event.cursor < madeAt);
    const newest = toggles.map((event) => event.data as EventData["connector.toggled"]).findLast((toggle) => toggle.id === id);
    if (newest) return newest.on === false;
    const created: StoredEvent | undefined = eventsOfTypes(db, ["thread.created"], chat)[0];
    if (!created) return false;
    chat = (created.data as EventData["thread.created"]).branch?.from;
    madeAt = created.cursor;
  }
  return false;
}

// Off because a chat above it, one a model started it under, has it off
// (decision 5). Nothing the owner does in the child lifts that.
export function heldOffAbove(db: Database, thread: string, id: string): boolean {
  return startedAbove(db, thread).some((chat) => toggledOff(db, chat, id));
}

// Changes the servers in settings.json through its versioned writer. A broken
// file is never written over: that would lose everything in it.
export function editServers(file: string, change: (servers: ConnectorServer[]) => ConnectorServer[]): void {
  const { settings, problem } = readSettings(file);
  if (problem) throw new Error(`Fix settings.json first: ${problem}`);
  const connectors = settings.connectors ?? {};
  const next = { ...settings, connectors: { ...connectors, servers: change(connectors.servers ?? []) } };
  // Nor is one that wouldn't read back: every setting in it would be ignored.
  const checked = settingsSchema.safeParse(next);
  if (!checked.success) throw new Error(`That change would break settings.json: ${z.prettifyError(checked.error)}`);
  writeSettings(file, next);
}

// connector-tools.json: per server, each tool's text as the owner last had
// it. desk's own file in DESK_HOME, so one that doesn't read is started again.
function readAccepted(file: string): Record<string, Record<string, ToolText>> {
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isObject(parsed) ? (parsed as Record<string, Record<string, ToolText>>) : {};
  } catch {
    return {};
  }
}

function writeAccepted(file: string, all: Record<string, Record<string, ToolText>>): void {
  const temp = `${file}.tmp`;
  writeFileSync(temp, "", { mode: 0o600 });
  chmodSync(temp, 0o600);
  writeFileSync(temp, `${JSON.stringify(all, null, 2)}\n`);
  renameSync(temp, file);
}

// The running desk's manager, which the tool source reads. Without one, new
// chats get no connector tools and old chats' calls say connectors are off.
let active: Connectors | undefined;

export function useConnectors(connectors: Connectors | undefined): void {
  active?.stop();
  active = connectors;
}

export const connectorTools: ToolSource = {
  forNewChat: (chosen) => active?.forNewChat(chosen) ?? { tools: [], pinned: {} },
  forPinned: (created) => active?.forPinned(created) ?? [],
};
