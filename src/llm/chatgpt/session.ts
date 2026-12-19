// The saved ChatGPT sign-in (docs/spec/chatgpt.md, decisions 5 and 6): the
// "chatgpt" entry in credentials.json, the access token on demand, refresh
// before expiry and one at a time, sign-out with revoke, and what Settings may
// know. A token leaves this file only as the access token for one request:
// never in the status, an error message or a log line.
import { z } from "zod";
import { readSavedFile, writeSavedFile } from "../connection.ts";
import type { Account } from "./id-token.ts";
import { discover, type Discovery, type Fetch, PLAN_SCOPE, refreshTokens, revokeToken, SignInError, type TokenSet } from "./oauth.ts";

// A request finding its token this close to expiry waits for a refresh first.
const ON_DEMAND_MS = 60_000;
// The timer renews this long before expiry, and tries again this long after a failure.
const RENEW_LEAD_MS = 5 * 60_000;
const RETRY_MS = 60_000;
// setTimeout fires at once past this (about 24.8 days); a timer that fires early just waits again.
const MAX_TIMER_MS = 2 ** 31 - 1;
export const SIGN_IN_AGAIN = "Sign in to ChatGPT again in Settings, Model providers.";
export const UNCONFIRMED_SIGN_OUT = "Signed out here, but ChatGPT didn't confirm it. Disconnect desk in ChatGPT, Settings, Security and login.";
export const RENEWED_WHEN_RUNNING = "The ChatGPT sign-in's token has expired; desk renews it when it runs.";
export const NO_PLAN_USE = "ChatGPT didn't allow plan use for desk. Continue with ChatGPT again in Settings, Model providers.";

const savedTokensSchema = z.object({
  access: z.string().min(1),
  refresh: z.string().min(1),
  id: z.string().nullable(),
  expiresAt: z.string(),
  scopes: z.array(z.string()),
  earliestRefreshAt: z.string().nullable(),
});
const entrySchema = z.object({
  issuer: z.string(),
  hostId: z.string().min(1),
  clientId: z.string().optional(),
  account: z.object({ sub: z.string(), email: z.string().nullable() }).optional(),
  tokens: savedTokensSchema.optional(),
});
type SavedTokens = z.infer<typeof savedTokensSchema>;
type Entry = z.infer<typeof entrySchema>;

export type ChatGptStatus = { signedIn: boolean; email: string | null; planUse: boolean; error: string | null };
type SessionOpts = { home: string; issuer: string; fetch: Fetch; now?: () => number };

// A refresh may leave out the scopes and the ID token; the ones it had stay.
function toSaved(tokens: TokenSet, before?: SavedTokens): SavedTokens {
  const earliest = tokens.earliestRefreshAt;
  return {
    access: tokens.access,
    refresh: tokens.refresh,
    id: tokens.id ?? before?.id ?? null,
    expiresAt: new Date(tokens.expiresAt).toISOString(),
    scopes: tokens.scopes ?? before?.scopes ?? [],
    earliestRefreshAt: earliest === null ? null : new Date(earliest).toISOString(),
  };
}

export function createChatGptSession(opts: SessionOpts) {
  const now = opts.now ?? Date.now;
  let problem: string | null = null;
  let refreshing: Promise<string> | null = null;
  let discovery: Promise<Discovery> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function readEntry(): Entry | null {
    const parsed = entrySchema.safeParse(readSavedFile(opts.home).saved.chatgpt);
    return parsed.success ? parsed.data : null;
  }

  // A sign-in made under another issuer (the dev fake, or OpenAI itself) counts
  // as signed out, so a real token never goes to the fake, nor a fake one to OpenAI.
  function ourEntry(): Entry | null {
    const entry = readEntry();
    return entry?.issuer === opts.issuer ? entry : null;
  }

  // Read, change and write with no await between, so every other entry survives.
  function writeEntry(entry: Entry): void {
    const { saved } = readSavedFile(opts.home);
    writeSavedFile(opts.home, { ...saved, chatgpt: entry });
  }

  // Made once per install and kept through sign-out and a change of issuer.
  function hostId(): string {
    const existing = readEntry()?.hostId;
    if (existing) return existing;
    const made = `urn:uuid:${crypto.randomUUID()}`;
    writeEntry({ issuer: opts.issuer, hostId: made });
    return made;
  }

  function ourEntryOrNew(): Entry {
    return ourEntry() ?? { issuer: opts.issuer, hostId: hostId() };
  }

  // What the next authorize URL needs: no client id means a first sign-in.
  function registration(): { hostId: string; clientId: string | null; loginHint: string | null } {
    const entry = ourEntryOrNew();
    return { hostId: entry.hostId, clientId: entry.clientId ?? null, loginHint: entry.account?.email ?? null };
  }

  // Saved before the code is exchanged, so a failed exchange doesn't register desk twice.
  function saveClientId(clientId: string): void {
    writeEntry({ ...ourEntryOrNew(), clientId });
  }

  // After the code exchange and the ID token check. The account must be the one
  // desk signed in with before, because the issued client is bound to it.
  function saveSignIn(account: Account, tokens: TokenSet): void {
    const entry = ourEntry();
    if (!entry?.clientId) throw new SignInError("desk has no client id for this sign-in.", "refused");
    const isOtherAccount = entry.account !== undefined && entry.account.sub !== account.sub;
    if (isOtherAccount) throw new SignInError("That is a different ChatGPT account from the one desk signed in with before.", "refused");
    writeEntry({ ...entry, account, tokens: toSaved(tokens) });
    problem = null;
    start();
  }

  function clearTokens(): void {
    const entry = ourEntry();
    if (!entry) return;
    const { tokens: _cleared, ...kept } = entry;
    writeEntry(kept);
  }

  function discovered(): Promise<Discovery> {
    discovery ??= discover(opts.issuer, opts.fetch).catch((err) => {
      discovery = null;
      throw err;
    });
    return discovery;
  }

  async function refreshNow(): Promise<string> {
    const entry = ourEntry();
    if (!entry?.tokens || !entry.clientId) throw new SignInError(SIGN_IN_AGAIN, "ended");
    const sent = entry.tokens.refresh;
    const args = { refreshToken: sent, clientId: entry.clientId };
    let tokens: TokenSet;
    try {
      tokens = await refreshTokens(await discovered(), opts.fetch, args, now());
    } catch (err) {
      // An ended sign-in loses its tokens; a network error or a 5xx keeps them.
      // A sign-in saved while this refresh was out is newer, and stays.
      const hasEnded = err instanceof SignInError && err.outcome === "ended";
      const isStillSaved = ourEntry()?.tokens?.refresh === sent;
      if (hasEnded && isStillSaved) {
        clearTokens();
        problem = SIGN_IN_AGAIN;
      }
      throw err;
    }
    const latest = ourEntry();
    if (!latest?.tokens) throw new SignInError(SIGN_IN_AGAIN, "ended");
    if (latest.tokens.refresh !== sent) return latest.tokens.access;
    // The rotated refresh token is on disk before the new access token is used,
    // so a crash in between leaves desk holding the one that still works.
    writeEntry({ ...latest, tokens: toSaved(tokens, latest.tokens) });
    return tokens.access;
  }

  // Every refresh goes through this one promise. A refresh token works once,
  // and a second use ends the sign-in, so a second caller waits for the first.
  function refresh(): Promise<string> {
    refreshing ??= refreshNow().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  function usableTokens(): SavedTokens {
    const tokens = ourEntry()?.tokens;
    if (!tokens) throw new SignInError(SIGN_IN_AGAIN, "ended");
    if (!tokens.scopes.includes(PLAN_SCOPE)) throw new SignInError(NO_PLAN_USE, "refused");
    return tokens;
  }

  // The access token for one request. Waiting for a refresh costs the same
  // however long the chat is.
  async function accessToken(): Promise<string> {
    const tokens = usableTokens();
    const isFresh = Date.parse(tokens.expiresAt) - now() > ON_DEMAND_MS;
    return isFresh ? tokens.access : refresh();
  }

  // For a process other than the running desk, such as doctor: the saved token
  // while it is valid, and never a refresh.
  function savedAccessToken(): string {
    const tokens = usableTokens();
    if (Date.parse(tokens.expiresAt) > now()) return tokens.access;
    throw new SignInError(RENEWED_WHEN_RUNNING, "refused");
  }

  // Not before the server's earliest time, when it gave one.
  function renewAt(tokens: SavedTokens): number {
    const earliest = tokens.earliestRefreshAt === null ? 0 : Date.parse(tokens.earliestRefreshAt);
    return Math.max(Date.parse(tokens.expiresAt) - RENEW_LEAD_MS, earliest);
  }

  function stop(): void {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  // The timer runs only while desk runs, so only the running desk refreshes:
  // a second refresher would spend the refresh token and sign desk out.
  // soonest: how long to wait at least, even when renewal is due.
  function start(soonest = 0): void {
    stop();
    const tokens = ourEntry()?.tokens;
    if (!tokens) return;
    const untilRenewal = Math.max(soonest, renewAt(tokens) - now());
    timer = setTimeout(renewOnTime, Math.min(untilRenewal, MAX_TIMER_MS));
    timer.unref();
  }

  // A request may have refreshed already, so the time is checked again. A
  // refresh that may work later tries again in a minute; an ended one stops.
  async function renewOnTime(): Promise<void> {
    const tokens = ourEntry()?.tokens;
    if (!tokens) return;
    if (renewAt(tokens) > now()) return start();
    try {
      await refresh();
      // A token that lasts less than the lead time (the dev fake's) is due
      // again at once, so the timer waits a minute rather than refresh in a loop.
      start(RETRY_MS);
    } catch (err) {
      const hasEnded = err instanceof SignInError && err.outcome === "ended";
      if (!hasEnded) start(RETRY_MS);
    }
  }

  // Revokes the refresh token and clears the tokens whatever ChatGPT says,
  // keeping the host id, client id and account for the next sign-in. A refresh
  // in flight finishes first, so the newest refresh token is the one revoked.
  async function signOut(): Promise<{ confirmed: boolean }> {
    stop();
    await refreshing?.catch(() => {});
    const entry = ourEntry();
    if (!entry?.tokens || !entry.clientId) return { confirmed: true };
    // Cleared before revoking, so no request starts a refresh with this token.
    clearTokens();
    const args = { refreshToken: entry.tokens.refresh, clientId: entry.clientId };
    const confirmed = await discovered()
      .then((found) => revokeToken(found, opts.fetch, args))
      .catch(() => false);
    problem = confirmed ? null : UNCONFIRMED_SIGN_OUT;
    return { confirmed };
  }

  // How the last sign-in ended, when it didn't simply work, for Settings to show.
  function noteProblem(text: string): void {
    problem = text;
  }

  function status(): ChatGptStatus {
    const entry = ourEntry();
    const tokens = entry?.tokens;
    const email = tokens ? (entry?.account?.email ?? null) : null;
    return { signedIn: tokens !== undefined, email, planUse: tokens?.scopes.includes(PLAN_SCOPE) ?? false, error: problem };
  }

  return { hostId, registration, saveClientId, saveSignIn, accessToken, savedAccessToken, refresh, start, stop, signOut, noteProblem, status };
}
