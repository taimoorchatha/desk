// "Long chats" in Settings (docs/spec/compaction.md, decision 13): the
// default for every chat, saved as settings.json's `compaction` block. A field
// the owner never set stays out of the file, so desk's own default applies.
import { useEffect, useState } from "react";
import { deskFetch } from "../../api.ts";
import { contributionsOf, useRegistry } from "../../slots.tsx";
import { SettingRow } from "../settings/row.tsx";
import "./settings.css";

type Block = { auto?: boolean; at?: number; maxTokens?: number; prepareAt?: number; pauseAfterUndo?: boolean; flavour?: string; instructions?: string; windows?: Record<string, number> };
// Every window row is text until Save, so a half-typed number isn't lost.
type WindowRow = { model: string; tokens: string };

const DEFAULT_AT = 0.8;
const DEFAULT_MAX_TOKENS = 400_000;
const DEFAULT_PREPARE_AT = 0.7;
const SUMMARY = { id: "summary", label: "Summary" };

// Summary, then each flavour a package adds (compaction.flavour).
function flavours(): { id: string; label: string }[] {
  const added = contributionsOf("compaction.flavour").filter((each) => typeof each.id === "string" && typeof each.label === "string");
  return [SUMMARY, ...added.map((each) => ({ id: each.id as string, label: each.label as string }))];
}

const toRows = (windows: Block["windows"]): WindowRow[] => Object.entries(windows ?? {}).map(([model, tokens]) => ({ model, tokens: String(tokens) }));
const percentOf = (share: number) => String(Math.round(share * 100));

export function LongChatsSection() {
  useRegistry();
  const known = flavours();
  const [file, setFile] = useState<Record<string, unknown> | null>(null);
  const [draft, setDraft] = useState<Block>({});
  const [rows, setRows] = useState<WindowRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function send(init?: RequestInit) {
    const res = await deskFetch("/api/settings", init).catch(() => null);
    if (!res?.ok) {
      setSaved(false);
      setError(res ? await res.text() : "Can't reach desk.");
      return false;
    }
    const answer = await res.json();
    setFile(answer.file ?? {});
    setDraft(answer.file?.compaction ?? {});
    setRows(toRows(answer.file?.compaction?.windows));
    setError(null);
    return true;
  }
  useEffect(() => {
    void send();
  }, []);

  // An empty box drops the field, so desk's default applies again.
  function change<K extends keyof Block>(field: K, value: Block[K] | undefined) {
    const next = { ...draft, [field]: value };
    if (value === undefined) delete next[field];
    setDraft(next);
    setSaved(false);
  }
  const numberOf = (text: string) => (text === "" ? undefined : Number(text));
  const shareOf = (text: string) => (text === "" ? undefined : Number(text) / 100);

  async function save() {
    const windows = Object.fromEntries(rows.filter((row) => row.model.trim() !== "").map((row) => [row.model.trim(), Number(row.tokens)]));
    const { windows: _old, ...rest } = draft;
    const block: Block = Object.keys(windows).length > 0 ? { ...rest, windows } : rest;
    // Only this key is sent; the server keeps every other top-level key as it is.
    const body = JSON.stringify({ settings: { compaction: block } });
    setSaved(await send({ method: "PUT", headers: { "content-type": "application/json" }, body }));
  }

  function changeRow(at: number, edit: Partial<WindowRow>) {
    setRows(rows.map((row, index) => (index === at ? { ...row, ...edit } : row)));
    setSaved(false);
  }

  if (!file) return error ? <section className="settings-section"><h2>Long chats</h2><p className="error">{error}</p></section> : null;
  const isAuto = draft.auto !== false;
  const flavourUnknown = draft.flavour !== undefined && !known.some((flavour) => flavour.id === draft.flavour);
  return (
    <section className="settings-section">
      <h2>Long chats</h2>
      <p className="notice">When a chat nears its model's window, desk replaces the older part with a summary. This is the default for every chat; one chat can differ from its meter's menu.</p>
      <SettingRow label="Compact automatically">
        <input type="checkbox" checked={isAuto} onChange={(e) => change("auto", e.target.checked)} />
      </SettingRow>
      <div className="compaction-row" data-off={!isAuto}>
        at <input type="number" aria-label="Percent of the window" min={50} max={95} disabled={!isAuto} value={draft.at === undefined ? percentOf(DEFAULT_AT) : percentOf(draft.at)} onChange={(e) => change("at", shareOf(e.target.value))} />
        % of the model's window, never above
        <input type="number" aria-label="Most tokens" min={50000} step={10000} disabled={!isAuto} value={draft.maxTokens ?? DEFAULT_MAX_TOKENS} onChange={(e) => change("maxTokens", numberOf(e.target.value))} />
        tokens
      </div>
      <div className="compaction-row" data-off={!isAuto}>
        Prepare the summary early, from
        <input type="number" aria-label="Percent of that point" min={50} max={95} disabled={!isAuto} value={draft.prepareAt === undefined ? percentOf(DEFAULT_PREPARE_AT) : percentOf(draft.prepareAt)} onChange={(e) => change("prepareAt", shareOf(e.target.value))} />
        % of that point
      </div>
      <SettingRow label="After Undo, pause automatic compaction for that chat">
        <input type="checkbox" checked={draft.pauseAfterUndo !== false} onChange={(e) => change("pauseAfterUndo", e.target.checked)} />
      </SettingRow>
      <SettingRow label="How to condense" help={flavourUnknown ? `Desk has no "${draft.flavour}" flavour, so chats use Summary.` : undefined}>
        <select value={flavourUnknown ? "summary" : (draft.flavour ?? "summary")} onChange={(e) => change("flavour", e.target.value)}>
          {known.map((flavour) => <option key={flavour.id} value={flavour.id}>{flavour.label}</option>)}
        </select>
      </SettingRow>
      <SettingRow label="What summaries should keep" wide>
        <textarea value={draft.instructions ?? ""} onChange={(e) => change("instructions", e.target.value === "" ? undefined : e.target.value)} />
      </SettingRow>
      <h3>Model windows</h3>
      <p className="notice">Context windows for models desk doesn't know. Without one, desk doesn't compact that model's chats on its own.</p>
      {rows.map((row, at) => (
        <div className="compaction-row" key={at}>
          <input type="text" aria-label="Model" value={row.model} onChange={(e) => changeRow(at, { model: e.target.value })} />
          <input type="number" aria-label="Window in tokens" min={1} value={row.tokens} onChange={(e) => changeRow(at, { tokens: e.target.value })} />
          <button onClick={() => { setRows(rows.filter((_, index) => index !== at)); setSaved(false); }}>Remove</button>
        </div>
      ))}
      <button onClick={() => setRows([...rows, { model: "", tokens: "" }])}>Add a model</button>
      {error && <p className="error">{error}</p>}
      <div className="settings-actions">
        <button onClick={() => void save()}>Save</button>
        {saved && <span className="notice">Saved.</span>}
      </div>
    </section>
  );
}
