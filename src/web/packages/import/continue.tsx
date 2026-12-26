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
//
// "Continue from here" on one of the record's messages (#117) makes this box
// the edit box: it carries the record only up to that message, and starts
// with the owner's words there for them to change.
import { createContext, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { agentName } from "../../../agents/names.ts";
import type { RecordAgent } from "../../../import/agent.ts";
import { providerOf } from "../../../llm/providers.ts";
import type { Effort } from "../../../types.ts";
import { postJson } from "../../api.ts";
import { ModelPicker } from "../../model-picker.tsx";
import { modelValue, useModels } from "../../models.ts";
import { openThreadFrom } from "../../store.ts";
import { leaveSummaryDraft } from "./continues.tsx";
import { getJson, numberText } from "./requests.ts";

type FolderCheck = { folder: string } | { problem: string };
// recordAgent: the agent the record ran on (#142); desk starts on it when the
// model list has it. `on` is left out when the list didn't answer.
// picksNamed: desk starts it on the record's named agent too.
type RanOn = RecordAgent & { on?: boolean; picksNamed?: true };
export type Estimate = { model: string; provider: string; effort: Effort; efforts: Effort[]; tokens: number; budget: number; fits: boolean; summarizeTokens: number; summarizeFits: boolean; recordFolder?: FolderCheck; recordAgent?: RanOn };
type Pick = { model: string; provider: string } | null;
// The message "Continue from here" was pressed on, and the words the box starts with.
export type ContinuePoint = { id: string; text: string };

// A record's messages set the point through this, from the record's panel.
// Null where the record's messages are drawn without this box (in-place.tsx).
export const ContinueFrom = createContext<((point: ContinuePoint) => void) | null>(null);

const tokensText = (tokens: number) => `about ${numberText(tokens)} tokens`;

// Where the chat goes on, beside the agent it ran on, and its named agent:
// desk can start Kiro on one, and no other agent so far.
function RanOnLine({ ranOn, provider }: { ranOn: RanOn | undefined; provider: string }) {
  if (!ranOn) return null;
  // Not listed: switched off, or on but its program isn't found.
  if (ranOn.on === false) return <p className="notice">This chat ran on {ranOn.name}, which isn't available in desk (Settings, Agents), so it goes on the model picked here.</p>;
  if (provider !== ranOn.agent) return null;
  if (!ranOn.named) return <p className="notice">This chat ran on {ranOn.name}, so it goes on there.</p>;
  if (ranOn.picksNamed) return <p className="notice">This chat ran on {ranOn.name} as the agent "{ranOn.named}", so it goes on there, on that agent.</p>;
  return (
    <p className="notice">
      This chat ran on {ranOn.name} as the agent "{ranOn.named}", so it goes on {ranOn.name}. desk can't pick {ranOn.name}'s named agents, so it starts on its default agent.
    </p>
  );
}

function estimateQuery(pick: Pick, from: ContinuePoint | null): string {
  const query = new URLSearchParams();
  if (pick) {
    query.set("model", pick.model);
    query.set("provider", pick.provider);
  }
  if (from) query.set("at", from.id);
  return query.size === 0 ? "" : `?${query}`;
}

type Props = { thread: string; autoFocus?: boolean; from?: ContinuePoint | null; onLeaveFrom?: () => void };

export function ContinueComposer({ thread, autoFocus, from = null, onLeaveFrom }: Props) {
  const models = useModels();
  const [pick, setPick] = useState<Pick>(null);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  // The owner's effort for the new chat; null starts at the model's default.
  const [effort, setEffort] = useState<Effort | null>(null);
  const [isRecent, setRecent] = useState(false);
  const [text, setText] = useState("");
  const [inFolder, setInFolder] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One per draft, so a retried send finds the chat the first one made.
  const [clientId, setClientId] = useState(() => crypto.randomUUID());
  const box = useRef<HTMLTextAreaElement>(null);
  const base = `/api/imports/records/${encodeURIComponent(thread)}/continue`;
  const checked = estimate?.recordFolder;
  const folder = checked && "folder" in checked ? checked.folder : undefined;

  useEffect(() => {
    setError(null);
    getJson(`${base}${estimateQuery(pick, from)}`).then(setEstimate, (err) => setError(err instanceof Error ? err.message : String(err)));
  }, [base, pick?.model, pick?.provider, from?.id]);

  // Another point is another draft.
  useEffect(() => {
    if (!from) return;
    setText(from.text);
    setClientId(crypto.randomUUID());
    box.current?.focus();
  }, [from?.id]);

  function choose(value: string) {
    const model = models.find((each) => modelValue(each) === value);
    if (!model) return;
    setPick({ model: model.id, provider: providerOf(model) });
    setEffort(null);
  }

  // A reply continues the record in place (#127): its chat takes the record's
  // row and this tab. A summary, Find memories and Continue from here each
  // open a chat of their own; the record stays as it was.
  async function send(how: "whole" | "recent" | "summarize" | "memories") {
    const message = text.trim();
    const takesText = how !== "summarize" && how !== "memories";
    if (takesText && message === "") return;
    setBusy(true);
    setError(null);
    try {
      const inPlace = takesText && !from ? true : undefined;
      const body = { how, text: takesText ? message : undefined, clientId, model: estimate?.model, provider: estimate?.provider, workspace: inFolder ? folder : undefined, at: from?.id, effort: effort ?? undefined, inPlace };
      const { id, existing } = await postJson(base, body);
      // Another tab continued it first: the message goes to that chat.
      if (existing) await postJson(`/api/threads/${encodeURIComponent(id)}/messages`, { text: message, clientId });
      if (how === "summarize" && from && message !== "") leaveSummaryDraft(id, message);
      // Find memories leaves the owner's draft for a continuation of their own.
      if (how !== "memories") setText("");
      setClientId(crypto.randomUUID());
      onLeaveFrom?.();
      if (inPlace) openThreadFrom({ from: thread, thread: id, beside: false });
      else location.hash = `#t-${id}`;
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
  const picker = (
    <>
      <ModelPicker label="Model" models={models} value={modelValue({ id: estimate.model, provider: estimate.provider })} onChange={choose} disabled={busy} />
      {estimate.efforts.length > 0 && (
        <select aria-label="Effort" value={effort ?? estimate.effort} disabled={busy} onChange={(e) => setEffort(e.target.value as Effort)}>
          {estimate.efforts.map((level) => (
            <option key={level} value={level}>{level}</option>
          ))}
        </select>
      )}
    </>
  );
  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    const isSend = e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing;
    if (!isSend || how === null) return;
    e.preventDefault();
    void send(how);
  }

  const fromLine = from && (
    <p className="notice">
      The new chat carries this chat up to the message you picked. <button type="button" className="link" onClick={onLeaveFrom}>Carry all of it</button>
    </p>
  );
  if (how === null) {
    return (
      <div className="composer record-choices">
        {error && <p className="error">{error}</p>}
        {fromLine}
        <RanOnLine ranOn={estimate.recordAgent} provider={estimate.provider} />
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
      {fromLine}
      <RanOnLine ranOn={estimate.recordAgent} provider={estimate.provider} />
      {how === "recent" && (
        <p className="notice">
          This chat goes on with the newest messages that fit; the earlier ones stay readable here. <button type="button" className="link" onClick={() => setRecent(false)}>Back</button>
        </p>
      )}
      <textarea ref={box} aria-label="Continue this chat" placeholder="Continue this chat" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKeyDown} autoFocus={autoFocus} disabled={busy} />
      {folder && (
        <label className="record-folder">
          <input type="checkbox" checked={inFolder} onChange={(e) => setInFolder(e.target.checked)} /> Work in {folder}
        </label>
      )}
      {checked && "problem" in checked && <p className="record-folder">The new chat works in your default folder: {checked.problem}</p>}
      <div className="composer-bar">
        <span className="hint">{from ? "Enter opens a new chat that carries this one" : "Enter continues this chat here"} · {tokensText(estimate.tokens)}</span>
        {findMemories}
        {picker}
        <button className="send record-send" disabled={busy || text.trim() === ""} onClick={() => void send(how)}>Send</button>
      </div>
    </div>
  );
}
