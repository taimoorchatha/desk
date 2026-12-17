// The page's half of its session (docs/spec/signin.md, package SH). A browser
// sends desk's cookie to every port on 127.0.0.1, so a server on another port
// that the owner opens receives it too. So the cookie alone signs nothing in:
// each request also carries this second token, which the page keeps in
// localStorage, where only pages of this origin (port included) can read it.
import { deskFetch } from "./api.ts";

// socket.ts listens for another tab storing a new token under this key.
export const SESSION_KEY = "desk.session";
const TOKEN = /^[0-9a-f]{64}$/;

// Only something shaped like a token desk made is kept.
export function keepSessionToken(token: unknown): void {
  if (typeof token !== "string" || !TOKEN.test(token)) return;
  localStorage.setItem(SESSION_KEY, token);
}

export function sessionToken(): string | null {
  // Tests run without a browser, where there is no localStorage.
  if (typeof localStorage === "undefined") return null;
  const token = localStorage.getItem(SESSION_KEY);
  if (token === null || !TOKEN.test(token)) return null;
  return token;
}

// /setup hands the token over in the fragment (/#s=<token>), the one part of
// a URL a browser never sends anywhere. It leaves the address bar before
// anything reads the hash, so no bookmark or copied URL carries it. Any page
// can send the browser here with a fragment of its own, though, and a token
// kept unchecked would replace the real one and sign every desk tab out. So
// it is kept only once desk accepts it, beside the cookie the link set.
export async function takeSessionTokenFromUrl(): Promise<void> {
  const match = location.hash.match(/^#s=([0-9a-f]{64})$/);
  if (!match) return;
  history.replaceState(null, "", location.pathname + location.search);
  const fromLink = match[1]!;
  const res = await deskFetch("/api/status", { headers: { "x-desk-session": fromLink } }).catch(() => null);
  if (res?.status === 200) keepSessionToken(fromLink);
}
