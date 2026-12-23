// How the agent's browser shows in a chat: a screenshot is an image, never the
// page's HTML (invariant 6). Titles, URLs and the page's words are text.
import { useState } from "react";
import type { ToolRendererProps } from "../../slots.tsx";

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const STATUS_LABEL = { completed: "done", error: "failed", aborted: "aborted" };

// desk sets the image's type itself, and only base64 can go into the URL, so
// nothing the host sent can turn the URL into anything but a JPEG.
export function jpegUrl(data: string): string | null {
  if (!BASE64.test(data)) return null;
  return `data:image/jpeg;base64,${data}`;
}

// Clicking shows it larger inside desk: a link or a new tab would leave desk
// for a page the owner never asked to open.
export function Jpeg({ data, label }: { data: string; label: string }) {
  const [isLarge, setLarge] = useState(false);
  const url = jpegUrl(data);
  if (!url) return <p className="notice">desk couldn't show this image: it isn't a JPEG.</p>;
  return (
    <>
      <button className="browser-shot" aria-label={`Show ${label} larger`} onClick={() => setLarge(true)}>
        <img src={url} alt={label} />
      </button>
      {isLarge && (
        <div className="browser-large" role="dialog" aria-label={label} onClick={() => setLarge(false)} onKeyDown={(e) => e.key === "Escape" && setLarge(false)}>
          <img src={url} alt={label} />
          <button autoFocus onClick={() => setLarge(false)}>Close</button>
        </div>
      )}
    </>
  );
}

// A browser_screenshot step: its line, then the image, shown without opening
// the step, then the words the tool sent the model.
export function ScreenshotStep({ started, ended }: ToolRendererProps) {
  const status = ended ? STATUS_LABEL[ended.status] : "running";
  const images = (ended?.images ?? []).filter((image) => image.mediaType === "image/jpeg");
  return (
    <div className={`step ${status}`}>
      <details>
        <summary>
          {started.title} <span className="step-status">{status}</span>
        </summary>
        {ended && <pre>{ended.output}</pre>}
      </details>
      {images.map((image, i) => (
        <Jpeg key={i} data={image.data} label={`Screenshot ${i + 1}, ${image.width}×${image.height}`} />
      ))}
    </div>
  );
}
