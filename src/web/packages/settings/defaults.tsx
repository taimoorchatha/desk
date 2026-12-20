// "New threads" in Settings: what a new thread starts with, and which tools
// and packages are on, kept by the server in ~/.desk/settings.json
// (docs/spec/new-thread.md). A field left empty is not written, so desk's own
// default still applies to it.
import { useEffect, useState } from "react";
import type { Effort } from "../../../types.ts";
import { deskFetch } from "../../api.ts";
import { NOT_OFFERED, switchPackage } from "../../disabled-packages.ts";
import { FolderPicker } from "../../folder-picker.tsx";
import { ModelPicker } from "../../model-picker.tsx";
import { EFFORTS, modelValue, useModels } from "../../models.ts";
import { registeredIds, useRegistry } from "../../slots.tsx";
import { SettingRow } from "./row.tsx";

type Defaults = { model?: string; provider?: string; effort?: Effort; efforts?: Record<string, Effort>; workspace?: string; title?: string; system?: string; followLastModel?: boolean };
type SettingsFile = { defaults?: Defaults; disabledTools?: string[]; disabledPackages?: string[] } & Record<string, unknown>;
type Answer = { effective: { defaults: Required<Defaults> }; file: SettingsFile | null; problem: string | null; versions: string[]; tools: string[] };

function switched(off: string[], name: string, on: boolean): string[] {
  return on ? off.filter((each) => each !== name) : [...off, name];
}

export function NewThreadDefaults() {
  // A package turned on or off from the palette changes the boxes below.
  useRegistry();
  const models = useModels();
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [draft, setDraft] = useState<Defaults>({});
  // undefined until the owner flips a switch in that list on this page.
  const [offTools, setOffTools] = useState<string[] | undefined>();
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
  // The server keeps every key the body leaves out. A list goes only when the
  // owner switched something in it here, so a page loaded before another tab's
  // save or a hand edit doesn't quietly turn those tools back on. Packages
  // aren't here: a package switch saves and applies at once.
  const settings: SettingsFile = { defaults: draft, disabledTools: offTools };

  function switchTool(name: string, on: boolean) {
    setOffTools(switched(toolsOff, name, on));
    setDone(null);
  }

  async function turnPackage(id: string, on: boolean) {
    setDone(null);
    try {
      const off = await switchPackage(id, on);
      setAnswer({ ...answer!, file: { ...answer!.file, disabledPackages: off } });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  // A package that is off isn't registered, so the file names it.
  const packageIds = [...new Set([...registeredIds(), ...(answer.file?.disabledPackages ?? [])])].filter((id) => !NOT_OFFERED.includes(id));
  const draftValue = draft.model ? modelValue({ id: draft.model, provider: draft.provider }) : "";
  const modelListed = models.some((model) => modelValue(model) === draftValue);
  // A saved model the list doesn't hold, such as one that went away, still shows as chosen.
  const unlisted = { id: draft.model ?? "", name: draft.model ?? "", contextWindow: 0, efforts: [], provider: draft.provider };
  const withEfforts = models.filter((model) => model.efforts.length > 0);

  return (
    <section className="settings-section">
      <h2>New threads</h2>
      <p className="notice">What New thread starts with. A thread's own effort picker changes that thread only.</p>
      {answer.problem && <p className="error">settings.json can't be used, so desk's own defaults apply: {answer.problem}</p>}
      {error && <p className="error">{error}</p>}
      <SettingRow label="Model" asLabel={false}>
        <ModelPicker label="Model" models={draft.model && !modelListed ? [unlisted, ...models] : models} value={draftValue} empty="Desk's default" onChange={changeModel} />
      </SettingRow>
      {/* Absent means on: the owner asked for it (docs/spec/new-thread.md, 2026-12-18). */}
      <SettingRow label="New chats use the model you last picked">
        <input type="checkbox" checked={draft.followLastModel !== false} onChange={(e) => {
          setDraft({ ...draft, followLastModel: e.target.checked });
          setDone(null);
        }} />
      </SettingRow>
      <SettingRow label="Effort">
        <select value={draft.effort ?? ""} onChange={(e) => change("effort", e.target.value)}>
          <option value="">Desk's default</option>
          {EFFORTS.map((level) => <option key={level} value={level}>{level}</option>)}
        </select>
      </SettingRow>
      {withEfforts.map((model) => {
        const saved = draft.efforts?.[model.id];
        // A level from a hand-edited file or an older model list: show it rather than let the select fall to its first option.
        const savedNotTaken = saved !== undefined && !model.efforts.includes(saved);
        return (
          <SettingRow key={modelValue(model)} label={`Effort for ${model.name}`}>
            <select value={saved ?? ""} onChange={(e) => changeEffortOf(model.id, e.target.value)}>
              <option value="">Same as default</option>
              {model.efforts.map((level) => <option key={level} value={level}>{level}</option>)}
              {savedNotTaken && <option value={saved}>{saved} (not taken by {model.name})</option>}
            </select>
          </SettingRow>
        );
      })}
      {/* The picker draws its own label beside its Browse button. */}
      <div className="setting-row">
        <FolderPicker label="Folder" value={draft.workspace ?? ""} placeholder={fallback("workspace")} browseFrom={answer.effective.defaults.workspace} onChange={(path) => change("workspace", path)} />
      </div>
      <SettingRow label="Title" wide>
        <input value={draft.title ?? ""} placeholder={fallback("title")} onChange={(e) => change("title", e.target.value)} />
      </SettingRow>
      <SettingRow label="System prompt" wide>
        <textarea value={draft.system ?? ""} placeholder={fallback("system")} onChange={(e) => change("system", e.target.value)} />
      </SettingRow>
      <h3>Tools</h3>
      <p className="notice">New threads get the tools that are on. A thread keeps the tools it started with.</p>
      {answer.tools.map((name) => (
        <SettingRow key={name} label={name}>
          <input type="checkbox" checked={!toolsOff.includes(name)} onChange={(e) => switchTool(name, e.target.checked)} />
        </SettingRow>
      ))}
      {/* Above the packages, which save on their own as they are switched. */}
      <div className="settings-actions">
        <button onClick={() => save(settings)}>Save</button>
        {done && <span className="notice" role="status">{done}</span>}
      </div>
      <h3>Turn packages off</h3>
      <p className="notice">A package goes away as soon as you untick it, and comes back as soon as you tick it, with no reload. Settings, threads and the guard-rail packages aren't offered: without them you couldn't get back here or see a loosened guard rail. Settings is always at /#settings.</p>
      {packageIds.map((id) => (
        <SettingRow key={id} label={id}>
          <input type="checkbox" checked={registeredIds().includes(id)} onChange={(e) => void turnPackage(id, e.target.checked)} />
        </SettingRow>
      ))}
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
