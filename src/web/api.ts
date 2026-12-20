import { sessionToken } from "./session.ts";

// Every browser request to desk goes through deskFetch (a scan test refuses
// fetch anywhere else under src/web/), so a header the server comes to require
// is added here once and reaches every page.
export function deskFetch(path: string, init?: RequestInit): Promise<Response> {
  const token = sessionToken();
  // The token goes only to desk, as a path on this page's own origin: the scan
  // sends every fetch through here, one to another site included, and a
  // browser reads "//" or "/\" as the start of another host. A page with no
  // token sends none, and desk's 401 brings up the signed-out page.
  const isDeskPath = path.startsWith("/") && !path.startsWith("//") && !path.startsWith("/\\");
  if (!isDeskPath) return fetch(path, init);
  const headers = new Headers(init?.headers);
  // desk's guard refuses a request other than GET or HEAD unless it says it is
  // JSON, even one with no body, and checks that before the session, so a page
  // with no token still needs it to reach the 401. A body of another kind (a
  // file, a form) keeps the type the browser gives it.
  const method = (init?.method ?? "GET").toUpperCase();
  const sendsJsonOrNothing = init?.body === undefined || init?.body === null || typeof init.body === "string";
  const needsType = method !== "GET" && method !== "HEAD" && sendsJsonOrNothing && !headers.has("content-type");
  if (needsType) headers.set("content-type", "application/json");
  // A caller that names a token keeps it: the check of a sign-in link's does.
  if (token !== null && !headers.has("x-desk-session")) headers.set("x-desk-session", token);
  return fetch(path, { ...init, headers });
}

// A settings section that changes what a guard rail allows calls this after the
// save, and the badge (guard-rails package) reads the rails again. A window
// event rather than an import, so no package reaches into another's internals.
export const GUARD_RAILS_CHANGED = "desk:guard-rails-changed";

export function announceGuardRailsChanged(): void {
  window.dispatchEvent(new Event(GUARD_RAILS_CHANGED));
}

// Packages show a failure with String(err), which for a plain Error would put
// "Error: " before the words meant for the owner.
class DeskError extends Error {
  override toString() {
    return this.message;
  }
}

// Posting to desk's routes, for any package. A refusal throws with the
// server's words alone; a desk that can't be reached throws a sentence that says so.
export async function postJson(path: string, body: unknown): Promise<any> {
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const res = await deskFetch(path, init).catch(() => null);
  if (res === null) throw new DeskError("Can't reach desk. Is it running?");
  if (res.ok) return res.json();
  // A refusal comes as {error}, or as plain text when the body was malformed.
  const text = await res.text();
  let said = text;
  try {
    said = JSON.parse(text).error ?? text;
  } catch {}
  if (typeof said !== "string") said = text;
  // A page in place of an answer is never shown. Only a gateway status says desk
  // itself is down: a 500 page means desk answered and a route threw.
  const isHtml = said.trimStart().startsWith("<");
  const isDown = res.status === 502 || res.status === 503 || res.status === 504;
  if (isHtml && isDown) throw new DeskError("desk isn't answering right now. Is it running?");
  if (isHtml) throw new DeskError(`desk answered with an error page (HTTP ${res.status}); its terminal says why`);
  throw new DeskError(said || "desk refused that without saying why.");
}
