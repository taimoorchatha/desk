import { deskFetch } from "../../api.ts";

// Calls the machines routes (docs/spec/cloud.md, FV). A body makes it a POST.
// A refusal throws one plain line for the page: the server's own text for a
// 4xx, and that desk itself failed for a 5xx.
export async function call(path: string, body?: unknown): Promise<any> {
  const init = body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const res = await deskFetch(path, init);
  const text = await res.text();
  if (res.status >= 500) throw new Error(`desk failed (${res.status}): ${text}`);
  if (!res.ok) throw new Error(text || `desk refused (${res.status})`);
  return text ? JSON.parse(text) : null;
}

// The same check the server makes, for early feedback only: the server decides.
const DEST = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]{0,31}@)?[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;

export function isDest(text: string): boolean {
  return DEST.test(text);
}

// desk builds the sign-in URL itself from the box's code, so the page opens
// nothing else, whatever a box or a bug puts in the field.
const SIGN_IN = /^http:\/\/127\.0\.0\.1:\d+\/setup\?code=[0-9a-f]{64}$/;

export function isSignInUrl(url: unknown): url is string {
  return typeof url === "string" && SIGN_IN.test(url);
}
