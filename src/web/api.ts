// Every browser request to desk goes through deskFetch (a scan test refuses
// fetch anywhere else under src/web/), so a header the server comes to require
// is added here once and reaches every page.
export function deskFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(path, init);
}

// Posting to desk's routes, for any package. A refusal throws with the
// status and the server's text.
export async function postJson(path: string, body: unknown): Promise<any> {
  const res = await deskFetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  return res.json();
}
