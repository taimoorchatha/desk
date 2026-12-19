// Checks the ID token a ChatGPT sign-in returns (docs/spec/chatgpt.md, decision
// 3): its RS256 signature against the issuer's JWKS with crypto.subtle, then
// the issuer, audience, azp, expiry and nonce. One algorithm needs no JWT library.
import { z } from "zod";
import { askSignInServer, type Discovery, type Fetch, SignInError } from "./oauth.ts";

export type Account = { sub: string; email: string | null };
// now is milliseconds since the epoch.
export type IdTokenCheck = { clientId: string; nonce: string; now: number };

// Only RS256: a token naming "none", HS256 or anything else is refused before any key is used.
const headerSchema = z.object({ alg: z.literal("RS256"), kid: z.string().min(1) });
const claimsSchema = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  azp: z.string().optional(),
  exp: z.number(),
  nonce: z.string().optional(),
  sub: z.string().min(1),
  email: z.string().optional(),
});
const jwksSchema = z.object({ keys: z.array(z.object({ kid: z.string().optional(), kty: z.string(), n: z.string().optional(), e: z.string().optional() })) });
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

function decodePart(part: string): unknown {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

const refuse = (why: string) => new SignInError(`ChatGPT's ID token ${why}.`, "refused");

// The JWKS is fetched at each check: a sign-in is rare, and a rotated key then works at once.
async function signingKey(discovery: Discovery, fetch: Fetch, kid: string): Promise<CryptoKey> {
  const res = await askSignInServer(fetch, discovery.jwks, { method: "GET" });
  if (!res.ok) throw new SignInError(`ChatGPT's sign-in server answered ${res.status} for its keys.`, "retry");
  const parsed = jwksSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new SignInError("ChatGPT's sign-in server sent keys desk can't read.", "retry");
  const jwk = parsed.data.keys.find((key) => key.kid === kid && key.kty === "RSA");
  if (!jwk?.n || !jwk.e) throw refuse("is signed with a key ChatGPT doesn't list");
  try {
    return await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e }, RSA, false, ["verify"]);
  } catch {
    throw refuse("is signed with a key desk can't read");
  }
}

// Returns the account it names. sub is the account; the caller checks it is
// the same on a later sign-in, and that the plan scope was granted.
export async function verifyIdToken(idToken: string, discovery: Discovery, fetch: Fetch, check: IdTokenCheck): Promise<Account> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw refuse("isn't a signed token");
  const [headerPart, claimsPart, signaturePart] = parts as [string, string, string];
  const header = headerSchema.safeParse(decodePart(headerPart));
  if (!header.success) throw refuse("isn't signed with RS256");
  const key = await signingKey(discovery, fetch, header.data.kid);
  const signed = new TextEncoder().encode(`${headerPart}.${claimsPart}`);
  const isGenuine = await crypto.subtle.verify(RSA, key, Buffer.from(signaturePart, "base64url"), signed);
  if (!isGenuine) throw refuse("has a signature that doesn't match");

  const parsed = claimsSchema.safeParse(decodePart(claimsPart));
  if (!parsed.success) throw refuse("is missing a claim");
  const claims = parsed.data;
  const audiences = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
  // OpenID Connect Core 3.1.3.7: azp, when present, must be desk; with several audiences it must be present.
  const isOurAzp = claims.azp === undefined ? audiences.length === 1 : claims.azp === check.clientId;
  if (claims.iss !== discovery.issuer) throw refuse("names another issuer");
  if (!audiences.includes(check.clientId) || !isOurAzp) throw refuse("was issued to another app");
  if (claims.exp * 1000 <= check.now) throw refuse("has expired");
  if (claims.nonce !== check.nonce) throw refuse("doesn't answer this sign-in");
  return { sub: claims.sub, email: claims.email ?? null };
}
