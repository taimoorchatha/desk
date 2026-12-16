// "New threads" in Settings: what a new thread starts with, kept by the server
// in ~/.desk/settings.json (docs/spec/new-thread.md). A field left empty is
// not written, so desk's own default still applies to it.
import { useEffect, useState } from "react";
import type { Effort } from "../../../types.ts";
import { deskFetch } from "../../api.ts";
import { EFFORTS, useModels } from "../../models.ts";
import "./defaults.css";

type Defaults = { model?: string; effort?: Effort; efforts?: Record<string, Effort>; workspace?: string; title?: string; system?: string };
type SettingsFile = { defaults?: Defaults } & Record<string, unknown>;
type Answer = { effective: { defaults: Required<Defaults> }; file: SettingsFile | null; problem: string | null; versions: string[] };

export function NewThreadDefaults() {
  const models = useModels();
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [draft, setDraft] = useState<Defaults>({});
  const [error, setError] = useState<string | null>(null);
  // What the last Save or Restore did, cleared by the next change.
  const [done, setDone] = useState<string | null>(null);

  // Every call is fire-and-forget, so a thrown error must land here or the owner sees nothing.
  async function send(path: string, init?: RequestInit, doneText?: string) {
    try {
      const res = await deskFetch(path, init);
      if (!res.ok) {
        setDone(null);
        setError(await res.text());
        return;
      }
      const next: Answer = await res.json();
      setAnswer(next);
      setDraft(next.file?.defaults ?? {});
      setError(null);
      setDone(doneText ?? null);
    } catch (err) {
      setError(`Can't reach desk: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  useEffect(() => {
    void send("/api/settings");
  }, []);

  function save(settings: SettingsFile) {
    void send("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings }) }, "Saved. New threads start with these.");
  }

  function restore(stamp: string) {
    void send("/api/settings/restore", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ stamp }) }, `Restored the version from ${stamp}.`);
  }

  // An empty value drops the field, so the file only holds what the owner chose.
  function change(field: keyof Defaults, value: string) {
    const next: Defaults = { ...draft, [field]: value };
    if (value === "") delete next[field];
    setDraft(next);
    setDone(null);
  }

  function changeEffortOf(model: string, value: string) {
    const efforts = { ...draft.efforts, [model]: value as Effort };
    if (value === "") delete efforts[model];
    setDraft({ ...draft, efforts });
    setDone(null);
  }

  if (!answer) return <section className="settings-section"><h2>New threads</h2>{error && <p className="error">{error}</p>}</section>;
  const saved = answer.file?.defaults ?? {};
  // What an empty field falls back to, known only while the saved file leaves it unset.
  const fallback = (field: "workspace" | "title" | "system") => (saved[field] === undefined ? answer.effective.defaults[field] : "");
  // Unknown keys, such as ones a later desk adds, go back to the server untouched.
  const settings = { ...answer.file, defaults: draft };
  const modelListed = models.some((model) => model.id === draft.model);
  const withEfforts = models.filter((model) => model.efforts.length > 0);

  return (
    <section className="settings-section">
      <h2>New threads</h2>
      <p className="notice">What New thread starts with. A thread's own model and effort pickers change that thread only.</p>
      {answer.problem && <p className="error">settings.json can't be used, so desk's own defaults apply: {answer.problem}</p>}
      {error && <p className="error">{error}</p>}
      <label>
        Model{" "}
        <select value={draft.model ?? ""} onChange={(e) => change("model", e.target.value)}>
          <option value="">Desk's default</option>
          {draft.model && !modelListed && <option value={draft.model}>{draft.model}</option>}
          {models.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
        </select>
      </label>
      <label>
        Effort{" "}
        <select value={draft.effort ?? ""} onChange={(e) => change("effort", e.target.value)}>
          <option value="">Desk's default</option>
          {EFFORTS.map((level) => <option key={level} value={level}>{level}</option>)}
        </select>
      </label>
      {withEfforts.map((model) => {
        const saved = draft.efforts?.[model.id];
        // A level from a hand-edited file or an older model list: show it rather than let the select fall to its first option.
        const savedNotTaken = saved !== undefined && !model.efforts.includes(saved);
        return (
          <label key={model.id}>
            Effort for {model.name}{" "}
            <select value={saved ?? ""} onChange={(e) => changeEffortOf(model.id, e.target.value)}>
              <option value="">Same as default</option>
              {model.efforts.map((level) => <option key={level} value={level}>{level}</option>)}
              {savedNotTaken && <option value={saved}>{saved} (not taken by {model.name})</option>}
            </select>
          </label>
        );
      })}
      <label>
        Folder <input value={draft.workspace ?? ""} placeholder={fallback("workspace")} onChange={(e) => change("workspace", e.target.value)} />
      </label>
      <label>
        Title <input value={draft.title ?? ""} placeholder={fallback("title")} onChange={(e) => change("title", e.target.value)} />
      </label>
      <label>
        System prompt <textarea value={draft.system ?? ""} placeholder={fallback("system")} onChange={(e) => change("system", e.target.value)} />
      </label>
      <button onClick={() => save(settings)}>Save</button>
      {done && <span className="notice" role="status"> {done}</span>}
      {answer.versions.length > 0 && <h3>Earlier versions</h3>}
      <ul>
        {answer.versions.map((stamp) => (
          <li key={stamp}>
            {stamp} <button onClick={() => restore(stamp)}>Restore</button>
          </li>
        ))}
      </ul>
    </section>
  );
}
