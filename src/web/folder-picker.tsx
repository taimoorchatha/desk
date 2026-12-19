// A folder field with desk's own folder browser behind "Browse": a browser
// never hands a page a real path, so desk lists the subfolders. The field
// stays for pasting a path, and the server checks whatever is finally used.
// See docs/spec/workspace-change.md, "The folder picker".
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { deskFetch } from "./api.ts";
import "./folder-picker.css";

type Entry = { name: string; git: boolean; hidden: boolean; link?: true; own?: true };
type Listing = { path: string; parent: string | null; home: string; entries: Entry[]; more: boolean };
export type Shortcut = { path: string; tag?: string };
// browseFrom is where Browse opens while the field holds no absolute path.
type Props = { label: string; value: string; onChange: (path: string) => void; placeholder?: string; shortcuts?: Shortcut[]; browseFrom?: string; autoFocus?: boolean };
type Recent = { path: string; problem?: string };
const MAX_SHORTCUTS = 8;

function lastPart(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

export function FolderPicker({ label, value, onChange, placeholder, shortcuts = [], browseFrom = "", autoFocus }: Props) {
  const [open, setOpen] = useState(false);
  const browseRef = useRef<HTMLButtonElement>(null);
  function close() {
    setOpen(false);
    browseRef.current?.focus();
  }
  return (
    <div className="fp">
      <label>
        {label}
        <input value={value} placeholder={placeholder} spellCheck={false} autoFocus={autoFocus} onChange={(e) => onChange(e.target.value)} />
      </label>
      <button type="button" className="fp-browse" ref={browseRef} aria-expanded={open} onClick={() => setOpen(!open)}>Browse</button>
      {open && <FolderBrowser start={value.trim() || browseFrom} shortcuts={shortcuts} close={close} use={(path) => {
        onChange(path);
        close();
      }} />}
    </div>
  );
}

type BrowserProps = { start: string; shortcuts: Shortcut[]; close: () => void; use: (path: string) => void };

function FolderBrowser({ start, shortcuts, close, use }: BrowserProps) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [active, setActive] = useState(0);
  // The folders of the most recently active chats, after the caller's own.
  const [recent, setRecent] = useState<string[]>([]);
  // Only the latest folder asked for may land, however the answers arrive.
  const asked = useRef(0);
  const filterRef = useRef<HTMLInputElement>(null);

  async function go(path: string) {
    const ask = ++asked.current;
    const query = path ? `?path=${encodeURIComponent(path)}` : "";
    const res = await deskFetch(`/api/folders${query}`).catch(() => null);
    let answer: Listing | string = "Can't reach desk. Is it running?";
    if (res?.ok) answer = await res.json();
    else if (res) answer = await res.text();
    if (ask !== asked.current) return;
    if (typeof answer === "string") {
      setError(answer);
      return;
    }
    setListing(answer);
    setError(null);
    setFilter("");
    setActive(0);
  }
  // A typed path that isn't absolute means nothing yet, so it starts at home.
  const startsAtTyped = start.startsWith("/") || start.startsWith("~");
  useEffect(() => {
    void go(startsAtTyped ? start : "");
    deskFetch("/api/workspaces")
      .then((res) => (res.ok ? res.json() : []))
      .then((rows: Recent[]) => setRecent(rows.filter((row) => row.problem === undefined).map((row) => row.path)))
      .catch(() => {});
  }, []);
  const fromChats = recent.filter((path) => !shortcuts.some((shortcut) => shortcut.path === path)).map((path) => ({ path }));
  const allShortcuts: Shortcut[] = [...shortcuts, ...fromChats].slice(0, MAX_SHORTCUTS);

  const wanted = filter.toLowerCase();
  const shown = (listing?.entries ?? []).filter((entry) => (showHidden || !entry.hidden) && entry.name.toLowerCase().includes(wanted));
  const parts = listing?.path.split("/").filter(Boolean) ?? [];
  const crumbs = [{ name: "/", path: "/" }, ...parts.map((name, i) => ({ name, path: `/${parts.slice(0, i + 1).join("/")}` }))];

  function open(entry: Entry | undefined) {
    if (!listing || !entry || entry.own) return;
    const isRoot = listing.path === "/";
    void go(isRoot ? `/${entry.name}` : `${listing.path}/${entry.name}`);
  }

  // The picker sits inside other panels, whose own Enter and Escape mean
  // "start" and "close everything", so no key it handles goes further.
  function onKeyDown(e: KeyboardEvent) {
    e.stopPropagation();
    const inFilter = e.target === filterRef.current;
    const opens = e.key === "Enter" && inFilter && !e.nativeEvent.isComposing;
    const goesUp = e.key === "Backspace" && inFilter && filter === "" && Boolean(listing?.parent);
    let handled = true;
    if (e.key === "Escape") close();
    else if (e.key === "ArrowDown") setActive(Math.max(0, Math.min(active + 1, shown.length - 1)));
    else if (e.key === "ArrowUp") setActive(Math.max(active - 1, 0));
    else if (opens) open(shown[active]);
    else if (goesUp) void go(listing!.parent!);
    else handled = false;
    if (handled) e.preventDefault();
  }

  return (
    <div className="fp-pop" role="dialog" aria-label="Choose a folder" onKeyDown={onKeyDown}>
      <div className="fp-shortcuts">
        <button type="button" onClick={() => void go("~")}>Home</button>
        {allShortcuts.map((shortcut) => (
          <button type="button" key={shortcut.path} title={shortcut.path} onClick={() => void go(shortcut.path)}>
            <bdi>{lastPart(shortcut.path)}</bdi>
            {shortcut.tag && <span className="fp-tag">{shortcut.tag}</span>}
          </button>
        ))}
      </div>
      {/* The crumbs and the list redraw under the pointer once a folder loads, so a
          double-click's second click is skipped: it would open whatever landed there. */}
      {listing && (
        // Scrolled to its end, so the folder the owner is in stays in view.
        <nav className="fp-crumbs" aria-label="Path" ref={(node) => {
          if (node) node.scrollLeft = node.scrollWidth;
        }}>
          {crumbs.map((crumb) => (
            <button type="button" key={crumb.path} aria-current={crumb.path === listing.path ? "location" : undefined} onClick={(e) => {
              if (e.detail > 1) return;
              void go(crumb.path);
            }}>
              <bdi>{crumb.name}</bdi>
            </button>
          ))}
        </nav>
      )}
      <input className="fp-filter" ref={filterRef} aria-label="Filter folders" placeholder="Filter" value={filter} spellCheck={false} autoFocus onChange={(e) => {
        setFilter(e.target.value);
        setActive(0);
      }} />
      {error && <p className="error">{error}</p>}
      <ul className="fp-list" aria-label="Folders">
        {shown.map((entry, i) => (
          <li key={entry.name}>
            <button type="button" className={i === active ? "fp-active" : undefined} disabled={entry.own} title={entry.link ? "A link to another folder" : undefined} ref={i === active ? (node) => node?.scrollIntoView({ block: "nearest" }) : undefined} onClick={(e) => {
              if (e.detail > 1) return;
              open(entry);
            }}>
              <bdi className="fp-name">{entry.name}</bdi>
              {entry.git && <span className="fp-tag">git</span>}
              {entry.own && <span className="fp-tag">desk's own data</span>}
            </button>
          </li>
        ))}
        {listing && shown.length === 0 && <li className="fp-empty">{filter ? "No folder matches" : "No folders here"}</li>}
      </ul>
      {listing?.more && <p className="fp-note">Only the first 500 are listed; paste a path to go further.</p>}
      <div className="fp-actions">
        <label className="fp-hidden">
          <input type="checkbox" checked={showHidden} onChange={(e) => {
            setShowHidden(e.target.checked);
            setActive(0);
          }} /> Hidden
        </label>
        <button type="button" className="fp-use" disabled={!listing} onClick={() => listing && use(listing.path)}>Use this folder</button>
      </div>
    </div>
  );
}
