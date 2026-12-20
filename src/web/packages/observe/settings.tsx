// Settings → Observational memory (docs/spec/observational-memory.md,
// decision 11): settings.json's `observational` block, for every chat that
// condenses with observational memory. Turning it on is Long chats' "How to
// condense" for every chat, or a chat's meter menu for one. A field the owner
// never set stays out of the file, so desk's own default applies.
import { useEffect, useState } from "react";
import { providerOf } from "../../../llm/providers.ts";
import { deskFetch } from "../../api.ts";
import { useModels } from "../../models.ts";
import { SettingRow } from "../settings/row.tsx";

type Block = { observeEvery?: number; condenseAt?: number; keepRaw?: number; reflectAt?: number; model?: { provider: string; model: string } };

const OBSERVE_EVERY = 6000;
const CONDENSE_AT = 60_000;
const KEEP_RAW = 0.2;
const REFLECT_AT = 40_000;
const CHEAPEST = "";

// The fields this section writes. Settings → Suggested memories writes
// `promote` into the same block, and both stay mounted.
const OWN_FIELDS = ["observeEvery", "condenseAt", "keepRaw", "reflectAt", "model"] as const;

const keyOf = (model: { provider: string; model: string }) => `${model.provider} ${model.model}`;

export function ObservationalSection() {
  const models = useModels();
  const [draft, setDraft] = useState<Block | null>(null);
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
    setDraft(answer.file?.observational ?? {});
    setError(null);
    return true;
  }
  useEffect(() => {
    void send();
  }, []);

  if (!draft) return error ? <section className="settings-section"><h2>Observational memory</h2><p className="error">{error}</p></section> : null;

  // An empty box drops the field, so desk's default applies again.
  function change<K extends keyof Block>(field: K, value: Block[K] | undefined) {
    const next = { ...draft, [field]: value };
    if (value === undefined) delete next[field];
    setDraft(next);
    setSaved(false);
  }
  const numberOf = (text: string) => (text === "" ? undefined : Number(text));
  const shareOf = (text: string) => (text === "" ? undefined : Number(text) / 100);

  function pickModel(key: string) {
    if (key === chosen) return;
    const picked = models.find((model) => keyOf({ provider: providerOf(model), model: model.id }) === key);
    change("model", picked ? { provider: providerOf(picked), model: picked.id } : undefined);
  }

  // The PUT replaces the whole block, so the block is read fresh and only
  // this section's fields change: `promote` and any other key stay as saved.
  async function save() {
    const res = await deskFetch("/api/settings").catch(() => null);
    if (!res?.ok) {
      setSaved(false);
      setError(res ? await res.text() : "Can't reach desk.");
      return;
    }
    const block: Record<string, unknown> = { ...(await res.json()).file?.observational };
    for (const field of OWN_FIELDS) {
      delete block[field];
      if (draft![field] !== undefined) block[field] = draft![field];
    }
    const body = JSON.stringify({ settings: { observational: block } });
    setSaved(await send({ method: "PUT", headers: { "content-type": "application/json" }, body }));
  }

  const chosen = draft.model ? keyOf(draft.model) : CHEAPEST;
  const isListed = chosen === CHEAPEST || models.some((model) => keyOf({ provider: providerOf(model), model: model.id }) === chosen);
  return (
    <section className="settings-section">
      <h2>Observational memory</h2>
      <p className="notice">For chats that condense with observational memory: Long chats → How to condense, or one chat's meter menu. A small model keeps dated notes of the chat in the background, and they stand in for its oldest part once it is long.</p>
      <SettingRow label="Observe every (tokens)">
        <input type="number" min={2000} max={50000} step={1000} value={draft.observeEvery ?? OBSERVE_EVERY} onChange={(e) => change("observeEvery", numberOf(e.target.value))} />
      </SettingRow>
      <SettingRow label="Condense past (word-for-word tokens)">
        <input type="number" min={20000} step={5000} value={draft.condenseAt ?? CONDENSE_AT} onChange={(e) => change("condenseAt", numberOf(e.target.value))} />
      </SettingRow>
      <SettingRow label="Keeping at least (%)">
        <input type="number" min={10} max={50} value={Math.round((draft.keepRaw ?? KEEP_RAW) * 100)} onChange={(e) => change("keepRaw", shareOf(e.target.value))} />
      </SettingRow>
      <SettingRow label="Tidy observations past (tokens)">
        <input type="number" min={10000} step={5000} value={draft.reflectAt ?? REFLECT_AT} onChange={(e) => change("reflectAt", numberOf(e.target.value))} />
      </SettingRow>
      <SettingRow label="Observer model" help="The cheapest is the lowest-priced model on the chat's own provider, so a chat's text stays with it.">
        <select value={chosen} onChange={(e) => pickModel(e.target.value)}>
          <option value={CHEAPEST}>Cheapest on the chat's provider</option>
          {!isListed && <option value={chosen}>{draft.model!.model}</option>}
          {models.map((model) => {
            const key = keyOf({ provider: providerOf(model), model: model.id });
            return <option key={key} value={key}>{model.name ?? model.id}</option>;
          })}
        </select>
      </SettingRow>
      {error && <p className="error">{error}</p>}
      <div className="settings-actions">
        <button onClick={() => void save()}>Save</button>
        {saved && <span className="notice">Saved.</span>}
      </div>
    </section>
  );
}
