// "New threads" in Settings: what a new thread starts with, and which tools
// and packages are on, kept by the server in ~/.desk/settings.json
// (docs/spec/new-thread.md). A field left empty is not written, so desk's own
// default still applies to it.
import { useEffect, useState } from "react";
import type { Effort } from "../../../types.ts";
import { deskFetch } from "../../api.ts";
import { SHOWS_GUARD_RAILS } from "../../guard-rail-packages.ts";
import { ModelOptions } from "../../model-options.tsx";
import { EFFORTS, modelValue, useModels } from "../../models.ts";
import { registeredIds } from "../../slots.tsx";
import "./defaults.css";

type Defaults = { model?: string; provider?: string; effort?: Effort; efforts?: Record<string, Effort>; workspace?: string; title?: string; system?: string };
type SettingsFile = { defaults?: Defaults; disabledTools?: string[]; disabledPackages?: string[] } & Record<string, unknown>;
type Answer = { effective: { defaults: Required<Defaults> }; file: SettingsFile | null; problem: string | null; versions: string[]; tools: string[] };

// Turning `settings` off would take away the switch that turns it back on, and
// `threads` holds the only standing link here, so the page never offers them;
// settings.json still can. The guard-rail packages can't be turned off at all.
const NOT_OFFERED = ["settings", "threads", ...SHOWS_GUARD_RAILS];

function switched(off: string[], name: string, on: boolean): string[] {
  return on ? off.filter((each) => each !== name) : [...off, name];
}

export function NewThreadDefaults() {
  const models = useModels();
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [draft, setDraft] = useState<Defaults>({});
  // undefined until the owner flips a switch in that list on this page.
  const [offTools, setOffTools] = useState<string[] | undefined>();
  const [offPackages, setOffPackages] = useState<string[] | undefined>();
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
      setOffTools(undefined);
      setOffPackages(undefined);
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

  // The model and its provider are one choice: another provider's model is
  // saved with it, and Claude's, which is what no provider means, without.
  function changeModel(value: string) {
    const chosen = models.find((model) => modelValue(model) === value);
    const next: Defaults = { ...draft, model: chosen?.id, provider: chosen?.provider === "anthropic" ? undefined : chosen?.provider };
    if (!next.model) delete next.model;
    if (!next.provider) delete next.provider;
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
  const toolsOff = offTools ?? answer.file?.disabledTools ?? [];
  const packagesOff = offPackages ?? answer.file?.disabledPackages ?? [];
  // The server keeps every key the body leaves out. A list goes only when the
  // owner switched something in it here, so a page loaded before another tab's
  // save or a hand edit doesn't quietly turn those tools back on.
  const settings: SettingsFile = { defaults: draft, disabledTools: offTools, disabledPackages: offPackages };

  function switchTool(name: string, on: boolean) {
    setOffTools(switched(toolsOff, name, on));
    setDone(null);
  }

  function switchPackage(id: string, on: boolean) {
    setOffPackages(switched(packagesOff, id, on));
    setDone(null);
  }

  // A package the file turns off isn't registered, so the file names it.
  const packageIds = [...new Set([...registeredIds(), ...(answer.file?.disabledPackages ?? [])])].filter((id) => !NOT_OFFERED.includes(id));
  const draftValue = draft.model ? modelValue({ id: draft.model, provider: draft.provider }) : "";
  const modelListed = models.some((model) => modelValue(model) === draftValue);
  const withEfforts = models.filter((model) => model.efforts.length > 0);

  return (
    <section className="settings-section">
      <h2>New threads</h2>
      <p className="notice">What New thread starts with. A thread's own model and effort pickers change that thread only.</p>
      {answer.problem && <p className="error">settings.json can't be used, so desk's own defaults apply: {answer.problem}</p>}
      {error && <p className="error">{error}</p>}
      <label>
        Model{" "}
        <select value={draftValue} onChange={(e) => changeModel(e.target.value)}>
          <option value="">Desk's default</option>
          {draft.model && !modelListed && <option value={draftValue}>{draft.model}</option>}
          <ModelOptions models={models} />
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
          <label key={modelValue(model)}>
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
      <h3>Tools</h3>
      <p className="notice">New threads get the tools that are on. A thread keeps the tools it started with.</p>
      {answer.tools.map((name) => (
        <label key={name} className="switch">
          <input type="checkbox" checked={!toolsOff.includes(name)} onChange={(e) => switchTool(name, e.target.checked)} /> {name}
        </label>
      ))}
      <h3>Turn packages off</h3>
      <p className="notice">A change applies when desk's page next loads. Settings, threads and the guard-rail packages aren't offered: without them you couldn't get back here or see a loosened guard rail. Settings is always at /#settings.</p>
      {packageIds.map((id) => (
        <label key={id} className="switch">
          <input type="checkbox" checked={!packagesOff.includes(id)} onChange={(e) => switchPackage(id, e.target.checked)} /> {id}
        </label>
      ))}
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
