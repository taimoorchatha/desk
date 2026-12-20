// A record's files (docs/spec/import.md, decision 8), read from desk's
// guarded file route, which needs the page's token, so never by a bare URL.
// A plain image shows inline as a data: URL (the page's CSP allows no other
// kind); anything else is a download. Names are the record's text.
import { useEffect, useState } from "react";
import type { EventData, StoredEvent } from "../../../types.ts";
import { deskFetch } from "../../api.ts";

type FileEntry = NonNullable<EventData["import.message"]["files"]>[number];

// The types desk serves inline; an SVG can carry script, so it is a download.
const INLINE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

function sizeText(bytes: number): string {
  if (bytes < 1000) return `${bytes} bytes`;
  if (bytes < 1e6) return `${Math.round(bytes / 1000)} KB`;
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

async function readFile(event: StoredEvent, file: FileEntry): Promise<Response> {
  const res = await deskFetch(`/api/imports/files/${file.sha256}?event=${encodeURIComponent(event.id)}`);
  if (!res.ok) throw new Error((await res.text()) || "desk couldn't read this file.");
  return res;
}

function base64Of(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let at = 0; at < bytes.length; at += CHUNK) binary += String.fromCharCode(...bytes.subarray(at, at + CHUNK));
  return btoa(binary);
}

// The type is the one desk answered with, checked again here, so the URL
// can only ever be one of the four image types.
function Picture({ event, file }: { event: StoredEvent; file: FileEntry }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    readFile(event, file)
      .then(async (res) => {
        const type = res.headers.get("content-type") ?? "";
        if (!INLINE_TYPES.includes(type)) throw new Error("desk didn't answer with an image.");
        setUrl(`data:${type};base64,${base64Of(new Uint8Array(await res.arrayBuffer()))}`);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [event.id, file.sha256]);
  if (error) return <span className="error">{file.name}: {error}</span>;
  if (!url) return <span className="notice">{file.name}</span>;
  return <img className="imported-image" src={url} alt={file.name} />;
}

async function download(event: StoredEvent, file: FileEntry): Promise<void> {
  const blob = await (await readFile(event, file)).blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function Download({ event, file }: { event: StoredEvent; file: FileEntry }) {
  const [error, setError] = useState<string | null>(null);
  const save = () => download(event, file).catch((err) => setError(err instanceof Error ? err.message : String(err)));
  return (
    <span>
      <button type="button" className="link" onClick={() => void save()}>{file.name}</button> <span className="notice">{sizeText(file.bytes)}</span>
      {error && <span className="error"> {error}</span>}
    </span>
  );
}

export function FileList({ event }: { event: StoredEvent }) {
  const { files } = event.data as EventData["import.message"];
  if (!files || files.length === 0) return null;
  return (
    <ul className="imported-files">
      {files.map((file, i) => {
        const isKept = file.sha256 !== undefined;
        const isPicture = isKept && INLINE_TYPES.includes(file.mime);
        let shown = <span className="notice">{file.name} · {sizeText(file.bytes)} · not kept</span>;
        if (isPicture) shown = <Picture event={event} file={file} />;
        else if (isKept) shown = <Download event={event} file={file} />;
        return <li key={i}>{shown}</li>;
      })}
    </ul>
  );
}
