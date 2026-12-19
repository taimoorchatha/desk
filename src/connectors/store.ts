// A connector's saved connection (docs/spec/connectors.md, decisions 3 and 7,
// package CNE; audit row CN-6): its entry under "connectors" in
// credentials.json, the access token on demand, one refresh at a time with the
// rotated refresh token saved first, invalid_grant, disconnect with a revoke,
// a pasted bearer and a local server's secret env. A secret leaves this file
// only as the token for one request, or in `secrets` for scrubbing.
import { z } from "zod";
import { readSavedFile, writeSavedFile } from "../llm/connection.ts";
import { type AuthContext, type AuthServer, ConnectorAuthError, discoverAuth, refreshTokens, revokeToken, type TokenSet } from "./oauth.ts";

// A request finding its token this close to expiry waits for a refresh first.
const ON_DEMAND_MS = 60_000;
// The timer renews this long before expiry, and tries again this long after a failure.
const RENEW_LEAD_MS = 5 * 60_000;
const RETRY_MS = 60_000;
// setTimeout fires at once past this; a timer that fires early just waits again.
const MAX_TIMER_MS = 2 ** 31 - 1;

const tokensSchema = z.object({
  access: z.string().min(1),
  refresh: z.string().min(1).nullable(),
  expiresAt: z.string().nullable(),
  scopes: z.array(z.string()).nullable(),
});
// Loose, so a key a later desk adds survives this one's writes.
const entrySchema = z.looseObject({
  resource: z.string().optional(),
  issuer: z.string().optional(),
  clientId: z.string().optional(),
  redirectUri: z.string().optional(),
  // The WWW-Authenticate Connect found the sign-in through. Refresh and revoke
  // discover with it again: some servers publish their metadata only there [M5].
  challenge: z.string().nullable().optional(),
  workspace: z.string().nullable().optional(),
  tokens: tokensSchema.optional(),
  bearer: z.string().min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
type Entry = z.infer<typeof entrySchema>;
type SavedTokens = z.infer<typeof tokensSchema>;

// What Settings and doctor may know: never a token, a secret or a client id.
export type ConnectionStatus = { connected: boolean; workspace: string | null; expiresAt: number | null; error: string | null };

type Client = { resource: string; issuer: string; clientId: string; redirectUri: string; challenge: string | null };

type StoreOpts = {
  home: string;
  // The server's name and network rules, from settings and permissions.json.
  context(id: string): AuthContext;
  now?: () => number;
  discover?: typeof discoverAuth;
};

export function createConnectorStore(opts: StoreOpts) {
  const now = opts.now ?? Date.now;
  const discover = opts.discover ?? discoverAuth;
  const refreshing = new Map<string, Promise<string>>();
  const discovering = new Map<string, Promise<AuthServer>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const problems = new Map<string, string>();

  function savedConnectors(): Record<string, unknown> {
    const all = readSavedFile(opts.home).saved.connectors;
    const isObject = typeof all === "object" && all !== null && !Array.isArray(all);
    return isObject ? { ...(all as Record<string, unknown>) } : {};
  }

  // One entry that doesn't parse is ignored, never rewritten: its neighbours stay.
  function read(id: string): Entry | null {
    const parsed = entrySchema.safeParse(savedConnectors()[id]);
    return parsed.success ? parsed.data : null;
  }

  // Read, change and write with no await between, so every other entry survives.
  function write(id: string, entry: Entry | null): void {
    const { saved } = readSavedFile(opts.home);
    const connectors = savedConnectors();
    if (entry === null) delete connectors[id];
    else connectors[id] = entry;
    writeSavedFile(opts.home, { ...saved, connectors });
  }

  function clearTokens(id: string): void {
    const entry = read(id);
    if (!entry) return;
    const { tokens: _tokens, bearer: _bearer, ...kept } = entry;
    write(id, kept);
  }

  // A client id is keyed by its issuer and redirect URI, and never used with another.
  function savedClientId(id: string, issuer: string, redirectUri: string): string | null {
    const entry = read(id);
    const isSameClient = entry?.issuer === issuer && entry.redirectUri === redirectUri;
    return isSameClient ? (entry.clientId ?? null) : null;
  }

  // Saved before the browser leaves: re-registering can orphan the grants made
  // under the old id (Notion says so). A new issuer's id drops the old tokens.
  function saveClient(id: string, client: Client): void {
    const entry = read(id) ?? {};
    const isSameIssuer = entry.issuer === client.issuer && entry.resource === client.resource;
    write(id, isSameIssuer ? { ...entry, ...client } : { env: entry.env, ...client });
    discovering.delete(id);
  }

  function toSaved(tokens: TokenSet): SavedTokens {
    const expiresAt = tokens.expiresAt === null ? null : new Date(tokens.expiresAt).toISOString();
    return { access: tokens.access, refresh: tokens.refresh, expiresAt, scopes: tokens.scopes };
  }

  // After the code exchange, for the client saved just before it.
  function saveSignIn(id: string, tokens: TokenSet): void {
    const entry = read(id);
    if (!entry?.clientId) throw new ConnectorAuthError("desk has no client id for this sign-in.", "refused");
    const { bearer: _bearer, ...kept } = entry;
    write(id, { ...kept, workspace: tokens.workspace ?? entry.workspace ?? null, tokens: toSaved(tokens) });
    problems.delete(id);
    schedule(id);
  }

  // A token the owner pasted for the server at `url`: sent as it is, only
  // there, never refreshed.
  function saveBearer(id: string, url: string, bearer: string): void {
    const { tokens: _tokens, ...kept } = read(id) ?? {};
    write(id, { ...kept, resource: url, bearer });
    problems.delete(id);
  }

  function saveSecretEnv(id: string, env: Record<string, string>): void {
    write(id, { ...(read(id) ?? {}), env });
  }

  function secretEnv(id: string): Record<string, string> {
    return { ...(read(id)?.env ?? {}) };
  }

  // Everything to scrub from this connector's output, errors and stderr.
  function secrets(id: string): string[] {
    const entry = read(id);
    const found = [entry?.tokens?.access, entry?.tokens?.refresh, entry?.bearer, ...Object.values(entry?.env ?? {})];
    return found.filter((secret): secret is string => typeof secret === "string" && secret !== "");
  }

  // Found again once per run, and checked: a refresh token never goes to another issuer.
  function authServer(id: string, entry: Entry): Promise<AuthServer> {
    const ctx = opts.context(id);
    const found = discovering.get(id) ?? discover(entry.resource!, entry.challenge ?? null, ctx);
    discovering.set(id, found);
    return found.then(
      (server) => {
        if (server.issuer === entry.issuer) return server;
        throw new ConnectorAuthError(`${ctx.name}'s sign-in server has changed. Reconnect ${ctx.name} in Settings, Connectors.`, "refused");
      },
      (error: unknown) => {
        discovering.delete(id);
        throw error;
      },
    );
  }

  function ended(id: string): ConnectorAuthError {
    const name = opts.context(id).name;
    const error = new ConnectorAuthError(`The ${name} sign-in has ended. Reconnect ${name} in Settings, Connectors.`, "ended");
    problems.set(id, error.message);
    return error;
  }

  async function refreshNow(id: string): Promise<string> {
    const entry = read(id);
    const sent = entry?.tokens?.refresh;
    const canRefresh = typeof sent === "string" && entry?.clientId !== undefined && entry.resource !== undefined;
    if (!canRefresh) {
      clearTokens(id);
      throw ended(id);
    }
    let tokens: TokenSet;
    try {
      const server = await authServer(id, entry);
      tokens = await refreshTokens(server, { refreshToken: sent, clientId: entry.clientId! }, opts.context(id), now());
    } catch (error) {
      // An ended sign-in loses its tokens and keeps its client id; a network
      // error or a 5xx keeps them. A sign-in saved meanwhile is newer, and stays.
      const hasEnded = error instanceof ConnectorAuthError && error.outcome === "ended";
      const wasRefused = error instanceof ConnectorAuthError && error.outcome === "refused";
      const isStillSaved = read(id)?.tokens?.refresh === sent;
      if (hasEnded && isStillSaved) {
        clearTokens(id);
        problems.set(id, error.message);
      }
      // A refused refresh keeps the tokens, so status says connected while
      // every call fails once the access token expires: Settings shows why.
      if (wasRefused && isStillSaved) problems.set(id, error.message);
      throw error;
    }
    const latest = read(id);
    if (!latest?.tokens) throw ended(id);
    if (latest.tokens.refresh !== sent) return latest.tokens.access;
    // The rotated refresh token is on disk before the new access token is used,
    // so a crash in between leaves desk holding the one that still works.
    write(id, { ...latest, workspace: tokens.workspace ?? latest.workspace ?? null, tokens: toSaved(tokens) });
    problems.delete(id);
    return tokens.access;
  }

  // Every refresh of a connector goes through one promise. Notion revokes the
  // whole grant when a rotated refresh token comes back, so a second caller waits.
  function refresh(id: string): Promise<string> {
    const running = refreshing.get(id);
    if (running) return running;
    const started = refreshNow(id).finally(() => refreshing.delete(id));
    refreshing.set(id, started);
    return started;
  }

  // The token for one request to `url`, or null when there is none to send
  // there. `refused` is the one the server just answered 401 to: it gets one refresh.
  async function accessToken(id: string, url: string, refused?: string): Promise<string | null> {
    const entry = read(id);
    // Decision 7: a token goes only to the URL it was issued for, even when
    // settings now name another URL for this id (DESK_NOTION_FAKE does).
    if (!entry || !isSameResource(entry.resource, url)) return null;
    if (entry.bearer) return refused === entry.bearer ? null : entry.bearer;
    const tokens = entry.tokens;
    if (!tokens) return null;
    const expiresAt = tokens.expiresAt === null ? Infinity : Date.parse(tokens.expiresAt);
    const isFresh = expiresAt - now() > ON_DEMAND_MS;
    const wasRefused = refused !== undefined && refused === tokens.access;
    return isFresh && !wasRefused ? tokens.access : refresh(id);
  }

  function stopTimer(id: string): void {
    clearTimeout(timers.get(id));
    timers.delete(id);
  }

  // Only the running desk calls this, so only it refreshes: doctor and the real
  // test never do (CN-6). soonest: how long to wait at least.
  function schedule(id: string, soonest = 0): void {
    stopTimer(id);
    const expiresAt = read(id)?.tokens?.expiresAt;
    if (!expiresAt) return;
    const untilRenewal = Math.max(soonest, Date.parse(expiresAt) - RENEW_LEAD_MS - now());
    const timer = setTimeout(() => void renewOnTime(id), Math.min(untilRenewal, MAX_TIMER_MS));
    timer.unref();
    timers.set(id, timer);
  }

  // A request may have refreshed already, so the time is checked again. A
  // refresh that may work later tries again in a minute; an ended one stops.
  async function renewOnTime(id: string): Promise<void> {
    const expiresAt = read(id)?.tokens?.expiresAt;
    if (!expiresAt) return;
    if (Date.parse(expiresAt) - RENEW_LEAD_MS > now()) return schedule(id);
    try {
      await refresh(id);
      schedule(id, RETRY_MS);
    } catch (error) {
      const hasEnded = error instanceof ConnectorAuthError && error.outcome === "ended";
      if (!hasEnded) schedule(id, RETRY_MS);
    }
  }

  function start(): void {
    for (const id of Object.keys(savedConnectors())) schedule(id);
  }

  function stop(): void {
    for (const id of [...timers.keys()]) stopTimer(id);
  }

  // Revokes the refresh token and deletes the tokens or bearer whatever the
  // server says, keeping the client id for the next Connect. A refresh in
  // flight finishes first, so the newest refresh token is the one revoked.
  async function disconnect(id: string): Promise<{ confirmed: boolean }> {
    stopTimer(id);
    await refreshing.get(id)?.catch(() => {});
    const entry = read(id);
    problems.delete(id);
    // Cleared before revoking, so no request starts a refresh with this token.
    clearTokens(id);
    const sent = entry?.tokens?.refresh;
    const canRevoke = typeof sent === "string" && entry?.clientId !== undefined && entry.resource !== undefined;
    if (!canRevoke) return { confirmed: true };
    const ctx = opts.context(id);
    const confirmed = await authServer(id, entry)
      .then((server) => revokeToken(server, { refreshToken: sent, clientId: entry.clientId! }, ctx))
      .catch(() => false);
    if (!confirmed) problems.set(id, `Disconnected here, but ${ctx.name} didn't confirm it. Remove desk in ${ctx.name}'s settings.`);
    return { confirmed };
  }

  // Removing a server deletes its whole entry, after the same revoke.
  async function remove(id: string): Promise<{ confirmed: boolean }> {
    const result = await disconnect(id);
    write(id, null);
    problems.delete(id);
    discovering.delete(id);
    return result;
  }

  function status(id: string): ConnectionStatus {
    const entry = read(id);
    const tokens = entry?.tokens;
    const connected = tokens !== undefined || entry?.bearer !== undefined;
    const expiresAt = tokens?.expiresAt ? Date.parse(tokens.expiresAt) : null;
    return { connected, workspace: connected ? (entry?.workspace ?? null) : null, expiresAt, error: problems.get(id) ?? null };
  }

  return { savedClientId, saveClient, saveSignIn, saveBearer, saveSecretEnv, secretEnv, secrets, accessToken, refresh, start, stop, disconnect, remove, status };
}

export type ConnectorStore = ReturnType<typeof createConnectorStore>;

// Same origin and path, as discoverAuth compares a server with its metadata's `resource`.
function isSameResource(saved: string | undefined, url: string): boolean {
  if (saved === undefined) return false;
  const savedUrl = URL.parse(saved);
  const askedUrl = URL.parse(url);
  if (savedUrl === null || askedUrl === null) return false;
  return savedUrl.origin === askedUrl.origin && savedUrl.pathname === askedUrl.pathname;
}
