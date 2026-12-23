// Show raw (#116): a message's source text, as stored, in a monospace block.
// The text is a child of a <pre>, so React escapes it: markup in it shows as
// written and never becomes HTML.
import "./raw.css";

export function RawToggle({ raw, onToggle }: { raw: boolean; onToggle: () => void }) {
  return <button className="raw-toggle" aria-pressed={raw} onClick={onToggle}>{raw ? "Hide raw" : "Show raw"}</button>;
}

// data-copy: Copy takes what is shown, so the source while it shows.
export function RawText({ text }: { text: string }) {
  return <pre className="raw-text" data-copy="">{text}</pre>;
}
