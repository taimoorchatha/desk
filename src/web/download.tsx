// Saves what desk's download route answers to the owner's computer (#116).
// The route needs the page's token, so the bytes are fetched, then handed to
// the browser as a download of an inert type: never a page, never a
// navigation to the route.
import { useState } from "react";
import { deskFetch } from "./api.ts";
import "./download.css";

// No `what`: the whole chat.
export function downloadPath(thread: string, what?: "code" | "file", query: Record<string, string> = {}): string {
  const base = `/api/threads/${encodeURIComponent(thread)}/download${what ? `/${what}` : ""}`;
  const search = new URLSearchParams(query).toString();
  return search ? `${base}?${search}` : base;
}

// The name desk gave in Content-Disposition (RFC 5987 form).
function nameOf(disposition: string | null): string {
  const encoded = /filename\*=UTF-8''([^;]+)/.exec(disposition ?? "")?.[1];
  if (!encoded) return "download";
  try {
    return decodeURIComponent(encoded);
  } catch {
    return "download";
  }
}

// desk's refusal is a sentence. A page in place of one is never shown, as
// postJson in api.ts does: only a gateway status says desk itself is down.
async function refusalOf(res: Response): Promise<string> {
  const text = await res.text();
  const isHtml = text.trimStart().startsWith("<");
  const isDown = res.status === 502 || res.status === 503 || res.status === 504;
  if (isHtml && isDown) return "desk isn't answering right now. Is it running?";
  if (isHtml) return `desk answered with an error page (HTTP ${res.status}); its terminal says why`;
  return text || "desk couldn't make this download.";
}

export async function download(path: string): Promise<void> {
  const res = await deskFetch(path).catch(() => null);
  if (res === null) throw new Error("Can't reach desk. Is it running?");
  if (!res.ok) throw new Error(await refusalOf(res));
  const blob = new Blob([await res.arrayBuffer()], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = nameOf(res.headers.get("content-disposition"));
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function DownloadButton({ path }: { path: string }) {
  const [error, setError] = useState<string | null>(null);
  async function save() {
    setError(null);
    try {
      await download(path);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }
  return (
    <>
      <button className="download" onClick={() => void save()}>Download</button>
      {error && <span className="error" role="alert">{error}</span>}
    </>
  );
}
