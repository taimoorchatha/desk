// The record's composer (docs/spec/import.md, decision 4). Typing in a record
// opens a new desk chat that carries it as text, on the model picked here. A
// record too long to carry whole shows two buttons instead: carry the recent
// part, or have desk summarize it first. Both read desk's estimate for the
// picked model before anything is sent. Find memories starts a chat that
// reads the record and proposes memories, each asking the owner.
//
// "Work in <folder>" shows the record's folder as desk resolved and checked
// it, whole: the record's own text could read like a project folder in its
// first characters and lead somewhere else.
import { useEffect, useState, type KeyboardEvent } from "react";
import { agentName } from "../../../agents/names.ts";
import { providerOf } from "../../../llm/providers.ts";
import { postJson } from "../../api.ts";
import { ModelPicker } from "../../model-picker.tsx";
import { modelValue, useModels } from "../../models.ts";
import { getJson, numberText } from "./requests.ts";

type FolderCheck = { folder: string } | { problem: string };
export type Estimate = { model: string; provider: string; tokens: number; budget: number; fits: boolean; summarizeTokens: number; summarizeFits: boolean; recordFolder?: FolderCheck };
type Pick = { model: string; provider: string } | null;

const tokensText = (tokens: number) => `about ${numberText(tokens)} tokens`;

function pickQuery(pick: Pick): string {
  if (!pick) return "";
  return `?${new URLSearchParams({ model: pick.model, provider: pick.provider })}`;
}

type Props = { thread: string; autoFocus?: boolean };

export function ContinueComposer({ thread, autoFocus }: Props) {
  const models = useModels();
  const [pick, setPick] = useState<Pick>(null);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [isRecent, setRecent] = useState(false);
  const [text, setText] = useState("");
  const [inFolder, setInFolder] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One per draft, so a retried send finds the chat the first one made.
  const [clientId, setClientId] = useState(() => crypto.randomUUID());
  const base = `/api/imports/records/${encodeURIComponent(thread)}/continue`;
  const checked = estimate?.recordFolder;
  const folder = checked && "folder" in checked ? checked.folder : undefined;

  useEffect(() => {
    setError(null);
    getJson(`${base}${pickQuery(pick)}`).then(setEstimate, (err) => setError(err instanceof Error ? err.message : String(err)));
  }, [base, pick?.model, pick?.provider]);

  function choose(value: string) {
    const model = models.find((each) => modelValue(each) === value);
    if (model) setPick({ model: model.id, provider: providerOf(model) });
  }

  // The new chat opens; the record stays as it was.
  async function send(how: "whole" | "recent" | "summarize" | "memories") {
    const message = text.trim();
    const takesText = how !== "summarize" && how !== "memories";
    if (takesText && message === "") return;
    setBusy(true);
    setError(null);
    try {
      const body = { how, text: takesText ? message : undefined, clientId, model: estimate?.model, provider: estimate?.provider, workspace: inFolder ? folder : undefined };
      const { id } = await postJson(base, body);
      // Find memories leaves the owner's draft for a continuation of their own.
      if (how !== "memories") setText("");
      setClientId(crypto.randomUUID());
      location.hash = `#t-${id}`;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  }

  // A refusal keeps the picker, since the default desk tried may be one it
  // refuses here, such as an agent picked last for a new chat.
  if (!estimate) {
    if (!error) return <div className="composer" />;
    const picked = pick ? modelValue({ id: pick.model, provider: pick.provider }) : "";
    return (
      <div className="composer">
        <p className="error">{error}</p>
        <div className="composer-bar">
          <ModelPicker label="Model" models={models} value={picked} empty="Pick a model" onChange={choose} />
        </div>
      </div>
    );
  }
  const how = estimate.fits ? "whole" : isRecent ? "recent" : null;
  // An agent keeps its own history and tools, so it can't run desk's summary or memory chats.
  const onAgent = agentName(estimate.provider) !== undefined;
  // It carries the newest messages that fit, as the recent part does.
  const findMemories = !onAgent && (
    <button type="button" disabled={busy} onClick={() => void send("memories")} title="A new chat reads this one and proposes memories to keep; each asks you first">
      Find memories · {tokensText(Math.min(estimate.tokens, estimate.budget))}
    </button>
  );
  const picker = <ModelPicker label="Model" models={models} value={modelValue({ id: estimate.model, provider: estimate.provider })} onChange={choose} disabled={busy} />;
  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    const isSend = e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing;
    if (!isSend || how === null) return;
    e.preventDefault();
    void send(how);
  }

  if (how === null) {
    return (
      <div className="composer record-choices">
        {error && <p className="error">{error}</p>}
        <p className="notice">This chat is {tokensText(estimate.tokens)}, more than the {numberText(estimate.budget)} this model takes whole. It stays read-only until you choose:</p>
        <div className="composer-bar">
          <button type="button" disabled={busy} onClick={() => setRecent(true)}>Continue with the recent part</button>
          {!onAgent && <button type="button" disabled={busy || !estimate.summarizeFits} onClick={() => void send("summarize")}>Summarize, then continue · {tokensText(estimate.summarizeTokens)}</button>}
          {findMemories}
          {picker}
        </div>
        {!onAgent && !estimate.summarizeFits && <p className="notice">This model's window leaves no room to summarize; pick one with a larger window.</p>}
      </div>
    );
  }
  return (
    <div className="composer">
      {error && <p className="error">{error}</p>}
      {how === "recent" && (
        <p className="notice">
          The new chat carries the newest messages that fit; the earlier ones stay here. <button type="button" className="link" onClick={() => setRecent(false)}>Back</button>
        </p>
      )}
      <textarea aria-label="Continue this chat" placeholder="Continue this chat" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKeyDown} autoFocus={autoFocus} disabled={busy} />
      {folder && (
        <label className="record-folder">
          <input type="checkbox" checked={inFolder} onChange={(e) => setInFolder(e.target.checked)} /> Work in {folder}
        </label>
      )}
      {checked && "problem" in checked && <p className="record-folder">The new chat works in your default folder: {checked.problem}</p>}
      <div className="composer-bar">
        <span className="hint">Enter opens a new chat that carries this one · {tokensText(estimate.tokens)}</span>
        {findMemories}
        {picker}
        <button className="send record-send" disabled={busy || text.trim() === ""} onClick={() => void send(how)}>Send</button>
      </div>
    </div>
  );
}
