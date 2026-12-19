// A connector's OAuth sign-in (docs/spec/connectors.md, decision 7, package
// CND): the 401's WWW-Authenticate, Protected Resource Metadata (RFC 9728), the
// authorization server's metadata (RFC 8414, then OIDC), registration and PKCE.
// Pure apart from connectorFetch, which checks every URL a server names. No
// message made here holds a token or the server's own words.
import { z } from "zod";
import { checkConnectorUrl, connectorFetch, METADATA_LIMITS, type NetOptions, NetRefused } from "./net.ts";

// name is how the owner knows the server, as in "Notion's sign-in ...".
export type AuthContext = { name: string; net: NetOptions };

// ended: the sign-in is over and its tokens go. retry: try again later, keeping
// them. refused: this attempt failed, and nothing saved changes.
export class ConnectorAuthError extends Error {
  constructor(
    message: string,
    readonly outcome: "ended" | "retry" | "refused",
  ) {
    super(message);
  }
}

export type Challenge = { resourceMetadata: string | null; scope: string | null };

// The Bearer challenge's parameters, as `key=value` or `key="quoted \"value\""`.
// Reading stops at the first thing that isn't one, such as the next scheme.
export function readChallenge(header: string | null): Challenge {
  const found: Record<string, string> = {};
  const scheme = header ? /(?:^|[\s,])Bearer(?=\s|$)/i.exec(header) : null;
  if (header && scheme) {
    const param = /[\s,]*([A-Za-z0-9_-]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^\s,"]*)/y;
    param.lastIndex = scheme.index + scheme[0].length;
    for (let match = param.exec(header); match; match = param.exec(header)) {
      const [, key, raw] = match as unknown as [string, string, string];
      const value = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, "$1") : raw;
      found[key.toLowerCase()] ??= value;
    }
  }
  return { resourceMetadata: found.resource_metadata ?? null, scope: found.scope ?? null };
}

function parseUrl(text: string, base?: URL): URL | null {
  try {
    return new URL(text, base);
  } catch {
    return null;
  }
}

async function ask(ctx: AuthContext, url: string, init: BunFetchRequestInit): Promise<Response> {
  try {
    return await connectorFetch(url, init, { ...METADATA_LIMITS, ...ctx.net });
  } catch (error) {
    if (error instanceof NetRefused) throw new ConnectorAuthError(`${ctx.name}'s sign-in: ${error.message}`, "refused");
    throw new ConnectorAuthError(`desk couldn't reach ${ctx.name}'s sign-in server.`, "retry");
  }
}

// The first URL that answers 200 with a document the schema reads; a miss tries the next.
async function firstDocument<T>(ctx: AuthContext, urls: string[], schema: z.ZodType<T>): Promise<T | null> {
  for (const url of urls) {
    const res = await ask(ctx, url, { method: "GET", headers: { accept: "application/json" } });
    const parsed = schema.safeParse(res.ok ? await res.json().catch(() => null) : null);
    if (parsed.success) return parsed.data;
  }
  return null;
}

// RFC 8414's form: the well-known part goes between the origin and the path.
function insertWellKnown(url: URL, name: string): string {
  const path = url.pathname.replace(/\/$/, "");
  return `${url.origin}/.well-known/${name}${path}`;
}

const resourceMetadata = z.object({
  resource: z.string(),
  authorization_servers: z.array(z.string()).min(1),
  scopes_supported: z.array(z.string()).optional(),
});

const serverMetadata = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  registration_endpoint: z.string().optional(),
  revocation_endpoint: z.string().optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
});

// Everything a sign-in needs, read fresh at each Connect. issRequired: the
// server said its callback carries `iss` (RFC 9207), so one without it is refused.
export type AuthServer = {
  resource: string;
  issuer: string;
  authorize: string;
  token: string;
  registration: string | null;
  revocation: string | null;
  scope: string | null;
  issRequired: boolean;
};

// challengeHeader is the WWW-Authenticate of the server's 401, when it sent one.
export async function discoverAuth(serverUrl: string, challengeHeader: string | null, ctx: AuthContext): Promise<AuthServer> {
  const refuse = (words: string) => new ConnectorAuthError(`${ctx.name}${words}`, "refused");
  const server = new URL(serverUrl);
  const challenge = readChallenge(challengeHeader);
  const pointed = challenge.resourceMetadata ? parseUrl(challenge.resourceMetadata, server) : null;
  const resourceUrls = pointed ? [pointed.toString()] : [insertWellKnown(server, "oauth-protected-resource"), `${server.origin}/.well-known/oauth-protected-resource`];
  const resource = await firstDocument(ctx, [...new Set(resourceUrls)], resourceMetadata);
  if (!resource) throw refuse(" doesn't say how to sign in to it.");
  const named = parseUrl(resource.resource);
  const isSameResource = named?.origin === server.origin && named.pathname === server.pathname;
  if (!isSameResource) throw refuse("'s sign-in names another server.");
  const issuer = resource.authorization_servers[0]!;
  const issuerUrl = parseUrl(issuer);
  if (!issuerUrl) throw refuse("'s sign-in server isn't a web address.");
  const hasPath = issuerUrl.pathname.replace(/\/$/, "") !== "";
  const appended = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
  const metadataUrls = [insertWellKnown(issuerUrl, "oauth-authorization-server"), insertWellKnown(issuerUrl, "openid-configuration"), ...(hasPath ? [appended] : [])];
  const meta = await firstDocument(ctx, metadataUrls, serverMetadata);
  if (!meta) throw refuse("'s sign-in server sent nothing desk can read.");
  if (meta.issuer !== issuer) throw refuse("'s sign-in server names another issuer.");
  const hasPkce = meta.code_challenge_methods_supported?.includes("S256") ?? false;
  if (!hasPkce) throw refuse("'s sign-in doesn't support PKCE, so desk won't use it.");
  const endpoints = [meta.authorization_endpoint, meta.token_endpoint, meta.registration_endpoint, meta.revocation_endpoint];
  for (const endpoint of endpoints.filter((url) => url !== undefined)) {
    await checkConnectorUrl(endpoint, ctx.net).catch((error: unknown) => {
      throw error instanceof NetRefused ? refuse(`'s sign-in: ${error.message}`) : refuse("'s sign-in names an address desk can't use.");
    });
  }
  const onlyScope = resource.scopes_supported?.length === 1 ? resource.scopes_supported[0]! : null;
  return {
    resource: resource.resource,
    issuer,
    authorize: meta.authorization_endpoint,
    token: meta.token_endpoint,
    registration: meta.registration_endpoint ?? null,
    revocation: meta.revocation_endpoint ?? null,
    scope: challenge.scope ?? onlyScope,
    issRequired: meta.authorization_response_iss_parameter_supported ?? false,
  };
}

const registration = z.object({ client_id: z.string().min(1).max(500) });

// Dynamic Client Registration as a public, native client. Its client id must be
// saved before the browser leaves: re-registering can orphan the grants made
// under the old one (Notion says so).
export async function registerClient(server: AuthServer, redirectUri: string, ctx: AuthContext): Promise<string> {
  if (!server.registration) throw new ConnectorAuthError(`${ctx.name} doesn't let desk register itself. Give desk a client id for it in Settings.`, "refused");
  const body = {
    client_name: "desk",
    redirect_uris: [redirectUri],
    application_type: "native",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  const headers = { "content-type": "application/json", accept: "application/json" };
  const res = await ask(ctx, server.registration, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) throw new ConnectorAuthError(`${ctx.name} refused to register desk (${res.status}).`, res.status >= 500 ? "retry" : "refused");
  const parsed = registration.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new ConnectorAuthError(`${ctx.name} registered desk but sent no client id desk can read.`, "refused");
  return parsed.data.client_id;
}

export type SignInSecrets = { state: string; verifier: string };

function randomText(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

// Fresh on every attempt, so a state or verifier never works twice.
export function newSecrets(): SignInSecrets {
  return { state: randomText(), verifier: randomText() };
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return Buffer.from(digest).toString("base64url");
}

// Holds the state and the PKCE challenge, never the verifier.
export async function authorizeUrl(server: AuthServer, args: { clientId: string; redirectUri: string; secrets: SignInSecrets }): Promise<string> {
  const url = new URL(server.authorize);
  const params = url.searchParams;
  params.set("response_type", "code");
  params.set("client_id", args.clientId);
  params.set("redirect_uri", args.redirectUri);
  params.set("code_challenge", await pkceChallenge(args.secrets.verifier));
  params.set("code_challenge_method", "S256");
  params.set("state", args.secrets.state);
  params.set("resource", server.resource);
  if (server.scope !== null) params.set("scope", server.scope);
  return url.toString();
}

// Times are milliseconds since the epoch. refresh is null when the server
// issued none, since a client must not assume one; expiresAt is null when it
// didn't say. workspace is the workspace_name Notion adds to its answer.
export type TokenSet = { access: string; refresh: string | null; expiresAt: number | null; scopes: string[] | null; workspace: string | null };

const token = z.string().min(1).max(20_000);
const tokenResponse = z.object({
  access_token: token,
  refresh_token: token.optional(),
  token_type: z.string().refine((type) => type.toLowerCase() === "bearer"),
  expires_in: z.number().positive().optional(),
  scope: z.string().optional(),
  workspace_name: z.string().max(200).optional(),
});
// A longer answer is cut to this: refreshing early is harmless.
const MAX_LIFETIME_S = 30 * 24 * 3600;

// The body is read for its error code only, never shown. A refresh refused
// with invalid_grant means the connection is dead (Notion), so it has ended.
async function tokenError(res: Response, isRefresh: boolean, ctx: AuthContext): Promise<ConnectorAuthError> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  const error = body?.error;
  const code = typeof error === "string" && /^[a-z0-9_.-]{1,100}$/i.test(error) ? error : null;
  if (isRefresh && code === "invalid_grant") return new ConnectorAuthError(`The ${ctx.name} sign-in has ended. Reconnect ${ctx.name} in Settings, Connectors.`, "ended");
  return new ConnectorAuthError(`${ctx.name}'s sign-in server refused desk (${code ?? res.status}).`, res.status >= 500 ? "retry" : "refused");
}

async function tokenCall(server: AuthServer, form: Record<string, string>, ctx: AuthContext, now: number): Promise<TokenSet> {
  const res = await ask(ctx, server.token, { method: "POST", headers: { accept: "application/json" }, body: new URLSearchParams(form) });
  if (!res.ok) throw await tokenError(res, form.grant_type === "refresh_token", ctx);
  const parsed = tokenResponse.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new ConnectorAuthError(`${ctx.name}'s sign-in server sent tokens desk can't read.`, "refused");
  const answer = parsed.data;
  const lifetime = answer.expires_in === undefined ? null : Math.min(answer.expires_in, MAX_LIFETIME_S);
  return {
    access: answer.access_token,
    refresh: answer.refresh_token ?? null,
    expiresAt: lifetime === null ? null : now + lifetime * 1000,
    scopes: answer.scope === undefined ? null : answer.scope.split(" ").filter(Boolean),
    workspace: answer.workspace_name ?? null,
  };
}

export type ExchangeArgs = { code: string; verifier: string; clientId: string; redirectUri: string };

// The redirect URI must be the one the authorize URL sent, and resource binds
// the tokens to this server alone.
export async function exchangeCode(server: AuthServer, args: ExchangeArgs, ctx: AuthContext, now: number): Promise<TokenSet> {
  const form = { grant_type: "authorization_code", code: args.code, redirect_uri: args.redirectUri, client_id: args.clientId, code_verifier: args.verifier, resource: server.resource };
  return tokenCall(server, form, ctx, now);
}

// A server may rotate the refresh token or not; when it doesn't, the one used stays.
export async function refreshTokens(server: AuthServer, args: { refreshToken: string; clientId: string }, ctx: AuthContext, now: number): Promise<TokenSet> {
  const form = { grant_type: "refresh_token", refresh_token: args.refreshToken, client_id: args.clientId, resource: server.resource };
  const tokens = await tokenCall(server, form, ctx, now);
  return { ...tokens, refresh: tokens.refresh ?? args.refreshToken };
}

// True once the server confirms. One retry on a 5xx or a network error;
// anything else, or no revocation endpoint, is unconfirmed.
export async function revokeToken(server: AuthServer, args: { refreshToken: string; clientId: string }, ctx: AuthContext): Promise<boolean> {
  if (!server.revocation) return false;
  const form = { token: args.refreshToken, token_type_hint: "refresh_token", client_id: args.clientId };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await ask(ctx, server.revocation, { method: "POST", body: new URLSearchParams(form) }).catch(() => null);
    if (res?.ok) return true;
    const mayRetry = res === null || res.status >= 500;
    if (!mayRetry) return false;
  }
  return false;
}
