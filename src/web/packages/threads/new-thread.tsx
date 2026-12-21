// The sidebar's New thread split button. The main half starts a thread at once
// and leaves folder, model and effort to the server's defaults. The caret opens
// a panel to choose them, starting from the server's defaults: Settings', or
// the model last picked while Settings' switch is on.
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { modelOptionOf, optionsForModel } from "../../../agents/options.ts";
import type { Effort, ModelInfo } from "../../../types.ts";
import { deskFetch, postJson } from "../../api.ts";
import { FolderPicker } from "../../folder-picker.tsx";
import { ModelPicker } from "../../model-picker.tsx";
import { modelValue, useModels } from "../../models.ts";
import { Slot } from "../../slots.tsx";
import { CompactAutomatically, setAutoCompaction } from "../compaction/chat.tsx";
import { instructionsToAsk, InstructionsQuestion, type ToAsk } from "../instructions/question.tsx";
import type { UnderChoices } from "../children/under.ts";
import { NewThreadConnectors } from "./new-thread-connectors.tsx";
import "./new-thread.css";

const RECENT_KEY = "desk.recentFolders";
const RECENT_LIMIT = 8;

type Defaults = { model: string; provider?: string; effort: Effort; efforts?: Record<string, Effort>; workspace: string };
// What New thread posts; anything left out is the server's default. parent and
// carry make the chat one under another (docs/spec/child-chats.md, decision 2).
type NewBody = { workspace?: string; model?: string; provider?: string; effort?: string; parent?: string; carry?: true; connectors?: string[]; autoCompaction?: boolean; agentPicks?: Record<string, string> };
// "New chat under this one", asked for from a row's menu. A new `request` opens
// the panel again, even for the same parent.
export type Under = UnderChoices & { request: number };
// An empty model or effort is left to the server; serverPicks offers that as a
// choice when the default model isn't known or isn't listed.
type Panel = {
  defaults: Defaults | null;
  folders: string[];
  folder: string;
  model: string;
  effort: string;
  agentPicks: Record<string, string>; // an agent's model and effort, picked from what it last offered
  serverPicks: boolean;
  top: number;
  under?: { id: string; title: string };
  carry: boolean;
  // The connectors ticked in the panel; undefined while all are, which the server reads as every one that is on.
  connectors?: string[];
  // Set only once the owner flips the checkbox; undefined keeps settings.json's default.
  autoCompaction?: boolean;
};

// Settings' effective defaults, or null when they can't be read.
async function loadDefaults(): Promise<Defaults | null> {
  try {
    const res = await deskFetch("/api/settings");
    if (!res.ok) return null;
    const defaults = (await res.json())?.effective?.defaults;
    const usable = typeof defaults?.model === "string" && typeof defaults?.workspace === "string";
    return usable ? defaults : null;
  } catch {
    return null;
  }
}

// The effort the server would pick: the model's own, else the default, else
// high, and none for a model that takes no levels. `value` is the select's.
function effortFor(value: string, defaults: Defaults | null, models: ModelInfo[]): string {
  const model = models.find((each) => modelValue(each) === value);
  const levels = model?.efforts ?? [];
  const wanted = (model && defaults?.efforts?.[model.id]) ?? defaults?.effort;
  if (wanted && levels.includes(wanted)) return wanted;
  if (levels.includes("high")) return "high";
  return "";
}

// Saved by this browser, or edited by hand, so checked before use.
function recentFolders(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((each) => typeof each === "string").slice(0, RECENT_LIMIT) : [];
  } catch {
    return [];
  }
}

function rememberFolder(folder: string) {
  const others = recentFolders().filter((each) => each !== folder);
  localStorage.setItem(RECENT_KEY, JSON.stringify([folder, ...others].slice(0, RECENT_LIMIT)));
}

export function NewThread({ defaultWorkspace, under }: { defaultWorkspace: string; under?: Under }) {
  const models = useModels();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [error, setError] = useState<string | null>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const caretRef = useRef<HTMLButtonElement>(null);
  const starting = useRef(false);
  const [startsWith, setStartsWith] = useState<string | undefined>();
  // A chat waiting on the owner's answer about the folder's instruction files.
  const [asking, setAsking] = useState<{ body: NewBody; folder: string; toAsk: ToAsk } | null>(null);
  const isOpen = panel !== null;

  // Read each time the owner points at the button, so a model picked in a
  // chat since shows. A model this page doesn't list is left to the server.
  async function showDefault() {
    const defaults = await loadDefaults();
    const value = defaults ? modelValue({ id: defaults.model, provider: defaults.provider }) : "";
    const model = models.find((each) => modelValue(each) === value);
    setStartsWith(model ? `Starts with ${model.name}` : undefined);
  }

  // A click outside closes the panel, leaving focus where the click put it.
  useEffect(() => {
    if (!isOpen) return;
    const closeOutside = (e: PointerEvent) => {
      if (!splitRef.current?.contains(e.target as Node)) setPanel(null);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [isOpen]);

  // A thread can't be deleted, so a second press while one is starting must not
  // leave a stray empty thread behind. Unless the owner has just answered, a
  // folder with instruction files not yet approved asks first.
  async function start(body: NewBody, folder = "", answered = false) {
    if (starting.current) return;
    starting.current = true;
    try {
      const toAsk = answered ? null : await instructionsToAsk(body.workspace);
      if (toAsk) {
        setPanel(null);
        setAsking({ body, folder, toAsk });
        return;
      }
      const { autoCompaction, ...thread } = body;
      const { id } = await postJson("/api/threads", thread);
      if (folder) rememberFolder(folder);
      setError(null);
      setPanel(null);
      location.hash = `#t-${id}`;
      // The chat exists now, so a failure here is said without undoing the start.
      if (autoCompaction !== undefined) await setAutoCompaction(id, autoCompaction).catch((err) => setError(`The chat started, but its automatic compaction wasn't changed: ${err}`));
    } catch (err) {
      setError(String(err));
    } finally {
      starting.current = false;
    }
  }

  // A fast server can finish the first POST before a double-click's second
  // click lands, so that click is ignored by its count.
  function startNow(e: MouseEvent) {
    const isSecondClickOfDouble = e.detail > 1;
    if (isSecondClickOfDouble) return;
    void start({});
  }

  // With a parent, the panel starts from the parent's choices instead of Settings'.
  async function openPanel(parent?: UnderChoices) {
    // On a narrow screen the panel floats, so it needs to know where the bar ends.
    const top = (splitRef.current?.getBoundingClientRect().bottom ?? 0) + 6;
    const defaults = await loadDefaults();
    const wantedModel = parent ? parent.model : defaults ? modelValue({ id: defaults.model, provider: defaults.provider }) : "";
    const listed = models.some((each) => modelValue(each) === wantedModel);
    const model = listed ? wantedModel : "";
    const wantedFolder = parent?.folder || defaults?.workspace || "";
    const defaultFolder = defaults ? [defaults.workspace] : [];
    const folders = [...new Set([...(parent?.folder ? [parent.folder] : []), ...defaultFolder, ...recentFolders()])];
    const levels = models.find((each) => modelValue(each) === model)?.efforts ?? [];
    const effort = parent && levels.includes(parent.effort as Effort) ? parent.effort : effortFor(model, defaults, models);
    const under = parent && { id: parent.id, title: parent.title };
    setPanel({ defaults, folders, folder: wantedFolder, model, effort, agentPicks: {}, serverPicks: !listed, top, under, carry: false });
  }

  async function toggle() {
    if (isOpen) return setPanel(null);
    await openPanel();
  }

  useEffect(() => {
    if (under) void openPanel(under);
  }, [under?.request]);

  // Use and Not now both start the chat: the server loads what is approved.
  function startAnswered() {
    if (!asking) return;
    setAsking(null);
    void start(asking.body, asking.folder, true);
  }

  function startChosen() {
    if (!panel) return;
    // Sent as given, since a folder picked in Browse can end in a space.
    const folder = panel.folder.trim() === "" ? "" : panel.folder;
    const chosen = models.find((each) => modelValue(each) === panel.model);
    // Claude is what a new chat is without a provider, so only another one is named.
    const provider = chosen?.provider === "anthropic" ? undefined : chosen?.provider;
    const parent = panel.under?.id;
    const carry = panel.under && panel.carry ? (true as const) : undefined;
    const agentPicks = chosen?.agentOptions ? panel.agentPicks : undefined;
    void start({ workspace: folder || undefined, model: chosen?.id, provider, effort: panel.effort || undefined, parent, carry, connectors: panel.connectors, autoCompaction: panel.autoCompaction, agentPicks }, folder);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      setPanel(null);
      caretRef.current?.focus();
      return;
    }
    // Enter on a button stays that button's click, and Enter that confirms an
    // IME candidate only finishes the text; anywhere else it starts.
    const onButton = (e.target as HTMLElement).nodeName === "BUTTON";
    const isConfirmingIme = e.nativeEvent.isComposing;
    const isStart = e.key === "Enter" && !onButton && !isConfirmingIme;
    if (isStart) {
      e.preventDefault();
      startChosen();
    }
  }

  const chosenModel = models.find((each) => modelValue(each) === panel?.model);
  const levels = chosenModel?.efforts ?? [];
  const remembered = chosenModel?.agentOptions;
  const agentModelId = remembered && modelOptionOf(remembered.byModel[remembered.last] ?? [])?.id;
  const agentOptions = remembered ? optionsForModel(remembered, agentModelId ? panel?.agentPicks[agentModelId] : undefined) : [];

  // A new model brings its own options, so its other picks start over.
  function pickAgentOption(id: string, value: string) {
    setPanel((now) => now && { ...now, agentPicks: id === agentModelId ? { [id]: value } : { ...now.agentPicks, [id]: value } });
  }

  return (
    <div className="nt" ref={splitRef}>
      <div className="nt-split">
        <button type="button" className="nt-main" title={startsWith} onPointerEnter={() => void showDefault()} onFocus={() => void showDefault()} onClick={startNow}>New thread</button>
        <button type="button" className="nt-caret" ref={caretRef} aria-label="New thread options" aria-haspopup="dialog" aria-expanded={isOpen} onClick={() => void toggle()}>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
      {panel && (
        <div className="nt-panel" role="dialog" aria-label={panel.under ? `New chat under "${panel.under.title}"` : "New thread options"} style={{ top: panel.top }} onKeyDown={onKeyDown}>
          {panel.under && <p className="nt-title">New chat under "{panel.under.title}"</p>}
          <FolderPicker
            label="Folder"
            value={panel.folder}
            placeholder={defaultWorkspace || "Default folder"}
            shortcuts={panel.folders.map((path) => ({ path, tag: path === panel.defaults?.workspace ? "default" : undefined }))}
            autoFocus
            onChange={(folder) => setPanel((now) => now && { ...now, folder })}
          />
          <label>
            Model
            <ModelPicker label="Model" models={models} value={panel.model} empty={panel.serverPicks ? "Default" : undefined} block onChange={(value) => setPanel({ ...panel, model: value, effort: effortFor(value, panel.defaults, models), agentPicks: {} })} />
          </label>
          {chosenModel?.note && <p className="notice">{chosenModel.note}</p>}
          {agentOptions.map((option) => (
            <label key={option.id}>
              {option.name}
              <select value={panel.agentPicks[option.id] ?? option.current} onChange={(e) => pickAgentOption(option.id, e.target.value)}>
                {option.values.map((choice) => (
                  <option key={choice.value} value={choice.value}>{choice.name}</option>
                ))}
              </select>
            </label>
          ))}
          {levels.length > 0 && (
            <label>
              Effort
              <select value={panel.effort} onChange={(e) => setPanel({ ...panel, effort: e.target.value })}>
                {panel.effort === "" && <option value="">Default</option>}
                {levels.map((level) => (
                  <option key={level} value={level}>{level}</option>
                ))}
              </select>
            </label>
          )}
          {panel.under && (
            <label className="nt-carry">
              <input type="checkbox" checked={panel.carry} onChange={(e) => setPanel({ ...panel, carry: e.target.checked })} /> Carry this conversation
            </label>
          )}
          <NewThreadConnectors chosen={panel.connectors} onChange={(connectors) => setPanel((now) => now && { ...now, connectors })} />
          <CompactAutomatically chosen={panel.autoCompaction} onChange={(autoCompaction) => setPanel((now) => now && { ...now, autoCompaction })} />
          <button type="button" className="nt-start" onClick={startChosen}>Start</button>
          {!panel.under && <Slot name="threads.new" props={{ folder: panel.folder.trim() || panel.defaults?.workspace || defaultWorkspace, onDone: () => setPanel(null) }} />}
        </div>
      )}
      {asking && <InstructionsQuestion toAsk={asking.toAsk} onUse={startAnswered} onNotNow={startAnswered} />}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
