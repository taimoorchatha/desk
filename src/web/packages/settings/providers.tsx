// "Model providers" in Settings: each provider the owner added, its state, and
// what it takes to use it. A key is pasted here once and goes to the server;
// the page never holds one afterwards and no answer carries one back.
import { useEffect, useState, type FormEvent } from "react";
import type { EndpointStatus } from "../../../llm/connection.ts";
import { deskFetch, postJson } from "../../api.ts";
import { refreshModels, refreshProviders, useModels, useProviders, type Preset } from "../../models.ts";
import { ChatGptRow } from "./chatgpt.tsx";
import "./providers.css";

type Run = (work: () => Promise<unknown>) => Promise<void>;

function stateOf(endpoint: EndpointStatus, needsKey: boolean, modelCount: number): { text: string; isProblem: boolean } {
  // The server keeps the last Check's error until the next Check, but every
  // action reads the model lists again, so a listed model is newer than it.
  if (modelCount > 0) return { text: `Working: ${modelCount} ${modelCount === 1 ? "model" : "models"}`, isProblem: false };
  if (endpoint.error) return { text: endpoint.error, isProblem: true };
  if (needsKey && !endpoint.hasKey) return { text: "No key for this address", isProblem: true };
  if (endpoint.reachable) return { text: "Reachable, but it lists no models", isProblem: false };
  return { text: "Not checked yet", isProblem: false };
}

async function forgetKey(id: string): Promise<void> {
  const res = await deskFetch(`/api/credentials?provider=${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => null);
  if (res === null) throw new Error("Can't reach desk. Is it running?");
  if (!res.ok) throw new Error(await res.text());
}

type Added = { id: string; name: string; kind: string; baseUrl: string };
type Found = { kind: string; name: string; baseUrl: string };

// settings.json holds the endpoints and keeps its earlier versions, so a Remove can be undone from there.
async function saveEndpoints(endpoints: Added[]): Promise<void> {
  const init = { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ settings: { endpoints } }) };
  const res = await deskFetch("/api/settings", init).catch(() => null);
  if (res === null) throw new Error("Can't reach desk. Is it running?");
  if (!res.ok) throw new Error(await res.text());
}

const basics = (endpoints: EndpointStatus[]): Added[] => endpoints.map(({ id, name, kind, baseUrl }) => ({ id, name, kind, baseUrl }));

// An id comes from the kind and is fixed for life, because chats are pinned to it: openai, then openai-2.
function nextEndpoint(existing: Added[], kind: string, name: string, baseUrl: string): Added {
  const taken = new Set(existing.map((each) => each.id));
  for (let n = 1; ; n++) {
    const id = n === 1 ? kind : `${kind}-${n}`;
    if (!taken.has(id)) return { id, name: n === 1 ? name : `${name} ${n}`, kind, baseUrl };
  }
}

type RowProps = { endpoint: EndpointStatus; preset: Preset | undefined; modelCount: number; busy: boolean; canEditList: boolean; run: Run; remove: () => void };

function EndpointRow({ endpoint, preset, modelCount, busy, canEditList, run, remove }: RowProps) {
  const [apiKey, setApiKey] = useState("");
  const takesKey = preset?.key !== "none";
  const state = stateOf(endpoint, preset?.key === "required", modelCount);
  const keyText = endpoint.keySource === "env" ? "Key from the environment" : "Key saved in credentials.json";

  async function saveKey(e: FormEvent) {
    e.preventDefault();
    const sent = apiKey;
    setApiKey("");
    await run(() => postJson("/api/credentials", { provider: endpoint.id, apiKey: sent }));
  }

  return (
    <li className="provider">
      <strong>{endpoint.name}</strong> <code>{endpoint.baseUrl}</code>
      <div className={state.isProblem ? "error" : "notice"} role="status">{state.text}</div>
      {endpoint.warning && <div className="notice">{endpoint.warning}</div>}
      {endpoint.hasKey && <div className="notice">{keyText}</div>}
      {takesKey && (
        <form onSubmit={(e) => void saveKey(e)}>
          <input type="password" autoComplete="off" aria-label={`Key for ${endpoint.name}`} placeholder={endpoint.hasKey ? "Paste a new key" : "Paste a key"} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
          <button type="submit" disabled={busy || apiKey.trim() === ""}>Save key</button>
        </form>
      )}
      <button disabled={busy} onClick={() => void run(() => postJson("/api/credentials/check", { provider: endpoint.id }))}>Check</button>
      {endpoint.keySource === "file" && <button disabled={busy} onClick={() => void run(() => forgetKey(endpoint.id))}>Forget key</button>}
      <button disabled={busy || !canEditList} onClick={remove}>Remove</button>
    </li>
  );
}

function AddForm({ presets, busy, add }: { presets: Preset[]; busy: boolean; add: (kind: string, name: string, baseUrl: string) => void }) {
  const [kind, setKind] = useState(presets[0]?.kind ?? "");
  const preset = presets.find((each) => each.kind === kind);
  const [address, setAddress] = useState(presets[0]?.address ?? "");

  function pick(next: string) {
    setKind(next);
    setAddress(presets.find((each) => each.kind === next)?.address ?? "");
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (preset) add(kind, preset.name, address.trim());
  }

  return (
    <form onSubmit={submit}>
      <select aria-label="Kind of provider" value={kind} onChange={(e) => pick(e.target.value)}>
        {presets.map((each) => <option key={each.kind} value={each.kind}>{each.name}{each.untested ? " (untested)" : ""}</option>)}
      </select>
      {preset?.key !== "signin" && <input aria-label="Address" value={address} placeholder="http://127.0.0.1:8000/v1" spellCheck={false} onChange={(e) => setAddress(e.target.value)} />}
      <button type="submit" disabled={busy || address.trim() === ""}>Add</button>
      {preset?.untested && <p className="notice">Untested: this kind hasn't passed its own run against a real server yet.</p>}
    </form>
  );
}

// A hostname that names this machine, so a command with network on can reach it.
function isLoopback(baseUrl: string): boolean {
  const host = new URL(baseUrl).hostname;
  return host === "localhost" || host === "[::1]" || host.startsWith("127.");
}

// Audit L-4: only Linux's sandbox leaves loopback open to a command with network on.
const LINUX_NOTE =
  "On Linux, a command that has network on can reach this server on 127.0.0.1. Ollama has no authentication of its own, so such a command could pull, delete or run models.";

export function ProvidersSection() {
  const providers = useProviders();
  const models = useModels();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [onLinux, setOnLinux] = useState(false);
  // Why settings.json can't be read, if it can't: saving then would replace the whole file.
  const [fileProblem, setFileProblem] = useState<string | null>(null);

  async function readFileProblem() {
    const res = await deskFetch("/api/settings").catch(() => null);
    const answer = res?.ok ? await res.json().catch(() => null) : null;
    setFileProblem(answer?.problem ?? null);
  }
  useEffect(() => {
    void readFileProblem();
    void (async () => {
      const res = await deskFetch("/api/status").catch(() => null);
      const status = res?.ok ? await res.json().catch(() => null) : null;
      setOnLinux(status?.sandbox?.kind === "bwrap");
    })();
  }, []);

  // Whatever the work did, the lists are read again, so the page shows what the server now holds.
  const run: Run = async (work) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await postJson("/api/providers/refresh", {});
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    await Promise.all([refreshProviders(), refreshModels(), readFileProblem()]);
    setBusy(false);
  };

  // Only when this page is open, which is when desk may look: Ollama and LM Studio on their usual ports.
  const [found, setFound] = useState<Found[]>([]);
  async function findLocal() {
    const answer = await postJson("/api/providers/local", {}).catch(() => null);
    setFound(Array.isArray(answer?.found) ? answer.found : []);
  }
  useEffect(() => {
    void findLocal();
  }, []);

  const endpoints = providers?.endpoints ?? [];
  function add(kind: string, name: string, baseUrl: string) {
    void run(() => saveEndpoints([...basics(endpoints), nextEndpoint(endpoints, kind, name, baseUrl)])).then(findLocal);
  }
  function remove(id: string) {
    void run(() => saveEndpoints(basics(endpoints).filter((each) => each.id !== id)));
  }
  // ChatGPT has one id and one address, so a second one would be refused.
  const hasChatGpt = endpoints.some((endpoint) => endpoint.kind === "chatgpt");
  const addable = (providers?.presets ?? []).filter((preset) => !(hasChatGpt && preset.kind === "chatgpt"));
  const canEditList = fileProblem === null;
  const showLinuxNote = onLinux && endpoints.some((endpoint) => isLoopback(endpoint.baseUrl));
  const countOf = (id: string) => models.filter((model) => (model.provider ?? "anthropic") === id).length;
  return (
    <section className="settings-section">
      <h2>Model providers</h2>
      <p className="notice">Anthropic is set up under Connection. Add OpenAI, a server on this machine or a hosted one here.</p>
      {error && <p className="error">{error}</p>}
      {fileProblem && <p className="error">settings.json can't be used, so providers can't be added or removed until it is fixed: {fileProblem}</p>}
      {providers && endpoints.length === 0 && !fileProblem && <p>No other provider added yet.</p>}
      <ul className="providers">
        {endpoints.map((endpoint) => endpoint.kind === "chatgpt" ? (
          <ChatGptRow key={endpoint.id} modelCount={countOf(endpoint.id)} busy={busy} canEditList={canEditList} run={run} remove={() => remove(endpoint.id)} />
        ) : (
          <EndpointRow key={endpoint.id} endpoint={endpoint} preset={providers?.presets.find((each) => each.kind === endpoint.kind)} modelCount={countOf(endpoint.id)} busy={busy} canEditList={canEditList} run={run} remove={() => remove(endpoint.id)} />
        ))}
      </ul>
      {showLinuxNote && <p className="notice">{LINUX_NOTE}</p>}
      <div className="providers-actions">
        {found.map((server) => (
          <p key={server.kind}>
            {server.name} is running at {new URL(server.baseUrl).host}. <button disabled={busy || !canEditList} onClick={() => add(server.kind, server.name, server.baseUrl)}>Add it</button>
          </p>
        ))}
        {providers && <AddForm key={addable.map((preset) => preset.kind).join()} presets={addable} busy={busy || !canEditList} add={add} />}
        <p className="notice">Remove keeps the saved key for its address, so adding it again needs no paste, and chats on it stay readable until it is back. Forget the key first to delete it.</p>
        <button disabled={busy} onClick={() => void run(async () => {})}>Refresh models</button>
      </div>
    </section>
  );
}
