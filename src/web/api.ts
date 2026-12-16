// Every browser request to desk goes through deskFetch (a scan test refuses
// fetch anywhere else under src/web/), so a header the server comes to require
// is added here once and reaches every page.
export function deskFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(path, init);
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
  throw new DeskError(said || "desk refused that without saying why.");
}
