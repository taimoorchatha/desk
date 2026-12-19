// Sign in with ChatGPT's OAuth calls (docs/spec/chatgpt.md, decision 3): the
// discovery document, the authorize URL, the code exchange, refresh and revoke.
// Pure apart from the injected fetch. No error message made here holds a token
// or the server's own text, only an error code that matched a plain pattern.
import { z } from "zod";
import { scrubKey } from "../endpoints.ts";

export const ISSUER = "https://auth.openai.com";
export const RESOURCE = "https://api.openai.com/v1";
export const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
// A valid ID token alone doesn't allow plan usage; only this granted scope does.
export const PLAN_SCOPE = "chatgpt.tokens.use.direct";
// A first sign-in sends this, which registers desk and returns desk's own client id.
export const REGISTER_CLIENT_ID = "dynamic_agent_client";
export const AGENT_NAME = "desk";
const TIMEOUT_MS = 15_000;
// A longer answer is cut to this: refreshing early is harmless, and every saved
// time then stays a real date.
const MAX_LIFETIME_S = 30 * 24 * 3600;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type Discovery = { issuer: string; authorize: string; token: string; revoke: string; jwks: string };
export type SignInSecrets = { state: string; verifier: string; nonce: string };

// ended: the sign-in is over and its tokens go. retry: try again later, keeping
// the tokens. refused: this attempt failed, and nothing saved changes.
export class SignInError extends Error {
  constructor(
    message: string,
    readonly outcome: "ended" | "retry" | "refused",
  ) {
    super(message);
  }
}

// Only the port may vary; OpenAI refuses `localhost`, another scheme or another path.
export function redirectUriFor(port: number): string {
  return `http://127.0.0.1:${port}/auth/callback`;
}

export function isIssuedClientId(clientId: string): boolean {
  return clientId !== REGISTER_CLIENT_ID && /^[A-Za-z0-9_-]{1,200}$/.test(clientId);
}

function randomText(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

// Fresh on every attempt, so a state, verifier or nonce never works twice.
export function newSecrets(): SignInSecrets {
  return { state: randomText(), verifier: randomText(), nonce: randomText() };
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return Buffer.from(digest).toString("base64url");
}

// Every call refuses a redirect, so a token or code never follows one elsewhere.
export async function askSignInServer(fetch: Fetch, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new SignInError("desk couldn't reach ChatGPT's sign-in server.", "retry");
  }
}

const discoverySchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  revocation_endpoint: z.string(),
  jwks_uri: z.string(),
});

function hasOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

// Read at each sign-in. Every endpoint must be on the issuer's own origin, as
// OpenAI's own kit checks, so a changed document can't send a code elsewhere.
export async function discover(issuer: string, fetch: Fetch): Promise<Discovery> {
  const res = await askSignInServer(fetch, `${issuer}/.well-known/openid-configuration`, { method: "GET" });
  if (!res.ok) throw new SignInError(`ChatGPT's sign-in server answered ${res.status}.`, "retry");
  const parsed = discoverySchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new SignInError("ChatGPT's sign-in server sent a discovery document desk can't read.", "refused");
  const doc = parsed.data;
  if (doc.issuer !== issuer) throw new SignInError("ChatGPT's discovery document names another issuer.", "refused");
  const endpoints = [doc.authorization_endpoint, doc.token_endpoint, doc.revocation_endpoint, doc.jwks_uri];
  const origin = new URL(issuer).origin;
  const allOnIssuer = endpoints.every((url) => hasOrigin(url, origin));
  if (!allOnIssuer) throw new SignInError("ChatGPT's discovery document points outside its issuer.", "refused");
  return { issuer, authorize: doc.authorization_endpoint, token: doc.token_endpoint, revoke: doc.revocation_endpoint, jwks: doc.jwks_uri };
}

// clientId is null on a first sign-in, which registers desk under its own name.
// A later one sends the issued id and may hint the account's email.
export type AuthorizeArgs = { redirectUri: string; hostId: string; secrets: SignInSecrets; clientId: string | null; loginHint?: string };

// Holds the state and the PKCE challenge, never the verifier.
export async function authorizeUrl(discovery: Discovery, args: AuthorizeArgs): Promise<string> {
  const isFirst = args.clientId === null;
  const url = new URL(discovery.authorize);
  const params = url.searchParams;
  params.set("response_type", "code");
  params.set("client_id", args.clientId ?? REGISTER_CLIENT_ID);
  params.set("redirect_uri", args.redirectUri);
  params.set("scope", SCOPES);
  params.set("resource", RESOURCE);
  params.set("state", args.secrets.state);
  params.set("nonce", args.secrets.nonce);
  params.set("code_challenge", await pkceChallenge(args.secrets.verifier));
  params.set("code_challenge_method", "S256");
  params.set("ext_agent_host_id", args.hostId);
  if (isFirst) params.set("agent_name_hint", AGENT_NAME);
  if (!isFirst && args.loginHint) params.set("login_hint", args.loginHint);
  return url.toString();
}

// Times are milliseconds since the epoch. scopes is null when the server didn't
// say, as a refresh may not; the caller keeps the scopes it had.
export type TokenSet = { access: string; refresh: string; id: string | null; expiresAt: number; scopes: string[] | null; earliestRefreshAt: number | null };

const token = z.string().min(1).max(20_000);
const tokenResponse = z.object({
  access_token: token,
  refresh_token: token,
  id_token: token.optional(),
  token_type: z.string().refine((type) => type.toLowerCase() === "bearer"),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
  earliest_refresh_at: z.union([z.number(), z.string()]).optional(),
});

// The refresh token's own errors: the sign-in has ended, and signing in again is the only way back.
const ENDED_CODES = ["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"];

function nestedCode(value: unknown): unknown {
  return typeof value === "object" && value !== null ? (value as { code?: unknown }).code : undefined;
}

// Where OpenAI's own kit looks, in its order: `error` as text, then `error.code`,
// `detail.code` and `code`. A refresh error in any shape then ends the sign-in.
function errorCode(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const { error, detail, code } = body as { error?: unknown; detail?: unknown; code?: unknown };
  const fromError = typeof error === "string" ? error : nestedCode(error);
  const found = [fromError, nestedCode(detail), code].find((candidate) => typeof candidate === "string");
  return typeof found === "string" && /^[a-z0-9_.-]{1,100}$/i.test(found) ? found : null;
}

// The body is read for its error code only, never shown.
async function tokenError(res: Response): Promise<SignInError> {
  const code = errorCode(await res.json().catch(() => null));
  if (code && ENDED_CODES.includes(code)) return new SignInError(`The ChatGPT sign-in has ended (${code}). Sign in to ChatGPT again in Settings, Model providers.`, "ended");
  const outcome = res.status >= 500 ? "retry" : "refused";
  return new SignInError(`ChatGPT's sign-in server refused desk (${code ?? res.status}).`, outcome);
}

// Not documented as seconds or a date, so both are read; anything else is ignored.
function readTime(value: number | string | undefined): number | null {
  if (value === undefined) return null;
  const ms = typeof value === "number" ? value * 1000 : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

async function tokenCall(discovery: Discovery, fetch: Fetch, form: Record<string, string>, now: number): Promise<TokenSet> {
  const res = await askSignInServer(fetch, discovery.token, { method: "POST", body: new URLSearchParams(form) });
  if (!res.ok) throw await tokenError(res);
  const parsed = tokenResponse.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new SignInError("ChatGPT's sign-in server sent tokens desk can't read.", "refused");
  const answer = parsed.data;
  // The refresh token may have rotated already, so odd times are cut or ignored, never refused.
  const expiresAt = now + Math.min(answer.expires_in, MAX_LIFETIME_S) * 1000;
  const earliest = readTime(answer.earliest_refresh_at);
  const isEarliestUsable = earliest !== null && earliest >= now && earliest <= expiresAt;
  return {
    access: answer.access_token,
    refresh: answer.refresh_token,
    id: answer.id_token ?? null,
    expiresAt,
    scopes: answer.scope === undefined ? null : answer.scope.split(" ").filter(Boolean),
    earliestRefreshAt: isEarliestUsable ? earliest : null,
  };
}

export type ExchangeArgs = { code: string; redirectUri: string; clientId: string; verifier: string };

// The redirect URI must be the one the authorize URL sent.
export async function exchangeCode(discovery: Discovery, fetch: Fetch, args: ExchangeArgs, now: number): Promise<TokenSet> {
  const form = { grant_type: "authorization_code", code: args.code, redirect_uri: args.redirectUri, client_id: args.clientId, code_verifier: args.verifier, resource: RESOURCE };
  const tokens = await tokenCall(discovery, fetch, form, now);
  if (tokens.id === null) throw new SignInError("ChatGPT's sign-in server sent no ID token.", "refused");
  return tokens;
}

// No scope on a refresh, as OpenAI asks. The answer holds a new refresh token.
export async function refreshTokens(discovery: Discovery, fetch: Fetch, args: { refreshToken: string; clientId: string }, now: number): Promise<TokenSet> {
  const form = { grant_type: "refresh_token", refresh_token: args.refreshToken, client_id: args.clientId, resource: RESOURCE };
  return tokenCall(discovery, fetch, form, now);
}

// True once ChatGPT confirms; an empty 200 counts, even for a dead token. One
// retry on a 5xx or a network error; anything else is unconfirmed.
export async function revokeToken(discovery: Discovery, fetch: Fetch, args: { refreshToken: string; clientId: string }): Promise<boolean> {
  const form = { token: args.refreshToken, token_type_hint: "refresh_token", client_id: args.clientId };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await askSignInServer(fetch, discovery.revoke, { method: "POST", body: new URLSearchParams(form) }).catch(() => null);
    if (res?.ok) return true;
    const mayRetry = res === null || res.status >= 500;
    if (!mayRetry) return false;
  }
  return false;
}

// Before any text from elsewhere is shown or stored, once per token.
export function scrubTokens(text: string, tokens: Pick<TokenSet, "access" | "refresh" | "id">): string {
  const scrubbed = scrubKey(scrubKey(text, tokens.access), tokens.refresh);
  return scrubKey(scrubbed, tokens.id ?? undefined);
}
