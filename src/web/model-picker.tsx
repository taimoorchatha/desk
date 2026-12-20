// The one model picker, used by the composer, the New thread panel and
// Settings: a compact button that opens a searchable list, grouped by
// provider, with the owner's recent picks first. A chat is pinned to one
// provider, so the others' models show greyed out and say why.
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { EndpointStatus } from "../llm/connection.ts";
import { priceOf } from "../llm/prices.ts";
import type { ModelInfo } from "../types.ts";
import { groupByProvider, groupLabel, modelBadges, modelValue, providerName, useProviders, type Providers } from "./models.ts";
import { fuzzyScore } from "./fuzzy.ts";
import "./model-picker.css";

const RECENT_KEY = "desk.recentModels";
const RECENT_LIMIT = 5;
// Rows drawn per provider before "type to narrow", so a 500-model list opens at once.
const GROUP_CAP = 50;
// Servers that only run models on this machine, as src/awareness/prompt.ts counts them.
const LOCAL_KINDS = ["ollama", "lmstudio", "llamacpp"];
const TOOL_WARNINGS: Record<string, string> = { prompted: "weak at tools", none: "no tools" };

// meta is the short muted text on the right; detail is its full wording, shown on hover.
export type Row = { value: string; name: string; meta: string; detail: string; disabled: boolean };
export type Section = { id: string; label: string | null; note: string | null; rows: Row[]; more: number };
type Build = { models: ModelInfo[]; providers: Providers | null; pinned?: string; query: string; recent: string[]; empty?: string };

// Saved by this browser, or edited by hand, so checked before use.
export function recentModels(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((each) => typeof each === "string").slice(0, RECENT_LIMIT) : [];
  } catch {
    return [];
  }
}

export function rememberModel(value: string) {
  const others = recentModels().filter((each) => each !== value);
  localStorage.setItem(RECENT_KEY, JSON.stringify([value, ...others].slice(0, RECENT_LIMIT)));
}

// OpenRouter names a model "Vendor: Model"; the button has room for the model.
export function shortName(name: string): string {
  const cut = name.indexOf(": ");
  return cut === -1 ? name : name.slice(cut + 2);
}

function contextSize(tokens: number): string {
  return tokens >= 1_000_000 ? `${Math.round(tokens / 100_000) / 10}M` : `${Math.round(tokens / 1000)}k`;
}

function isLocalServer(endpoint: EndpointStatus): boolean {
  // Safari 17 has URL.canParse but no URL.parse.
  const host = URL.canParse(endpoint.baseUrl) ? new URL(endpoint.baseUrl).hostname : "";
  const isLoopback = host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
  return isLoopback && LOCAL_KINDS.includes(endpoint.kind);
}

// Only what desk knows, never a guess: a list price, else free or local from
// the endpoint, then the context window. A tool warning leads, since it matters most.
function metaOf(model: ModelInfo, endpoint: EndpointStatus | undefined): { meta: string; detail: string } {
  const price = priceOf(model.provider ?? "anthropic", model.id);
  const isFree = endpoint?.kind === "openrouter" && model.id.endsWith(":free");
  const isLocal = endpoint !== undefined && isLocalServer(endpoint);
  const short = [TOOL_WARNINGS[model.tools as string]];
  let cost = "";
  if (price) {
    short.push(`$${price.input}/$${price.output}`);
    cost = `$${price.input} in, $${price.output} out per 1M tokens (estimated)`;
  } else if (isFree) {
    short.push("free");
    cost = "free";
  } else if (isLocal) {
    short.push("local");
    cost = "runs on this machine";
  }
  const hasContext = model.contextWindow >= 1000;
  if (hasContext) short.push(contextSize(model.contextWindow));
  const badges = modelBadges(model);
  // Claude's badges leave out the context, which the list does know.
  const claudeContext = badges.length === 0 && hasContext ? `${contextSize(model.contextWindow)} context` : "";
  const detail = [cost, ...badges, claudeContext].filter(Boolean).join(" · ");
  return { meta: short.filter(Boolean).join(" · "), detail };
}

export function sectionsFor({ models, providers, pinned, query, recent, empty }: Build): Section[] {
  const isMatch = (text: string) => fuzzyScore(query, [text]) !== null;
  const isOther = (provider: string) => pinned !== undefined && provider !== pinned;
  const providerOf = (model: ModelInfo) => model.provider ?? "anthropic";
  const nameOf = (model: ModelInfo) => providerName(providerOf(model), providers);
  const scoreOf = (model: ModelInfo) => fuzzyScore(query, [model.name, model.id], [nameOf(model)]);
  // Best match first; typing nothing leaves every score equal, so the list keeps its order.
  const bestFirst = (found: ModelInfo[]) => {
    const scored = found.flatMap((model) => {
      const score = scoreOf(model);
      return score === null ? [] : [{ model, score }];
    });
    return scored.sort((a, b) => b.score - a.score).map((each) => each.model);
  };
  const rowOf = (model: ModelInfo): Row => {
    const endpoint = providers?.endpoints.find((each) => each.id === model.provider);
    return { value: modelValue(model), name: model.name, ...metaOf(model, endpoint), disabled: isOther(providerOf(model)) };
  };

  const sections: Section[] = [];
  if (empty !== undefined && isMatch(empty)) {
    sections.push({ id: "empty", label: null, note: null, rows: [{ value: "", name: empty, meta: "", detail: "", disabled: false }], more: 0 });
  }
  // A recent pick from a provider this chat can't use stays in its own greyed-out group.
  const usable = models.filter((model) => !isOther(providerOf(model)));
  const recentPicks = recent.flatMap((value) => usable.filter((model) => modelValue(model) === value));
  const recentShown = bestFirst(recentPicks);
  if (recentShown.length > 0) sections.push({ id: "recent", label: "Recent", note: null, rows: recentShown.map(rowOf), more: 0 });

  const groups = groupByProvider(models, pinned);
  // One provider, nothing pinned elsewhere and no recent picks: there is nothing
  // to name. ChatGPT's group keeps its name even alone, since it says the plan is used.
  const only = groups.length === 1 ? groups[0]!.provider : undefined;
  const isLoneUsable = only !== undefined && !isOther(only);
  const isUnnamed = isLoneUsable && only !== "chatgpt" && recentShown.length === 0;
  for (const group of groups) {
    const name = providerName(group.provider, providers);
    const found = bestFirst(group.models.filter((model) => !recentPicks.includes(model)));
    if (found.length === 0) continue;
    const label = isUnnamed ? null : groupLabel(group.provider, name);
    const note = isOther(group.provider) ? `Start a new chat to use ${name}` : null;
    const more = Math.max(0, found.length - GROUP_CAP);
    sections.push({ id: group.provider, label, note, rows: found.slice(0, GROUP_CAP).map(rowOf), more });
  }
  return sections;
}

type Place = { top?: number; bottom?: number; left: number; width: number; maxHeight: number };
const WIDTH = 340;
const MARGIN = 8;

// Fixed to the window, so a scrolling sidebar can't clip it, and on the side
// of the button with more room, so the composer's opens upward.
function placeFor(button: HTMLElement): Place {
  const rect = button.getBoundingClientRect();
  const width = Math.min(WIDTH, window.innerWidth - 2 * MARGIN);
  const left = Math.min(Math.max(rect.left, MARGIN), window.innerWidth - width - MARGIN);
  const below = window.innerHeight - rect.bottom - MARGIN;
  const above = rect.top - MARGIN;
  const opensBelow = below >= 320 || below >= above;
  const maxHeight = Math.min(420, opensBelow ? below : above) - 4;
  if (opensBelow) return { top: rect.bottom + 4, left, width, maxHeight };
  return { bottom: window.innerHeight - rect.top + 4, left, width, maxHeight };
}

type Props = { label: string; models: ModelInfo[]; value: string; onChange: (value: string) => void; pinned?: string; empty?: string; disabled?: boolean; block?: boolean };

export function ModelPicker({ label, models, value, onChange, pinned, empty, disabled, block }: Props) {
  const providers = useProviders();
  const [place, setPlace] = useState<Place | null>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<string | null>(null);
  const rootRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const isOpen = place !== null;

  // A click elsewhere, a resize or a scroll that moves the button closes it, since it no longer sits by its button.
  useEffect(() => {
    if (!isOpen) return;
    const closeOutside = (e: Event) => {
      if (!rootRef.current?.contains(e.target as Node)) setPlace(null);
    };
    // Not any scroll: another pane's chat scrolls itself on every streamed chunk.
    const closeOnScroll = (e: Event) => {
      const scroller = e.target as Node;
      const movesButton = scroller === document || scroller.contains(rootRef.current);
      if (movesButton) setPlace(null);
    };
    const close = () => setPlace(null);
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("scroll", closeOnScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("scroll", closeOnScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [isOpen]);

  const chosen = models.find((model) => modelValue(model) === value);
  const shown = chosen ? shortName(chosen.name) : value || (empty ?? "");
  const hasSeveral = new Set(models.map((model) => model.provider ?? "anthropic")).size > 1;
  const provider = chosen && hasSeveral ? providerName(chosen.provider ?? "anthropic", providers) : null;
  const sections = isOpen ? sectionsFor({ models, providers, pinned, query, recent: recentModels(), empty }) : [];
  const rows = sections.flatMap((section) => section.rows);
  const enabled = rows.filter((row) => !row.disabled);
  const activeRow = enabled.find((row) => row.value === active) ?? enabled[0];
  const optionId = (row: Row) => `${listId}-${rows.indexOf(row)}`;

  function open() {
    setQuery("");
    setActive(value);
    setPlace(placeFor(buttonRef.current!));
  }

  function close() {
    setPlace(null);
    buttonRef.current?.focus();
  }

  function pick(row: Row) {
    if (row.disabled) return;
    if (row.value) rememberModel(row.value);
    close();
    if (row.value !== value) onChange(row.value);
  }

  // Every key handled here stops, so Enter can't also start a New thread and Esc can't close its panel.
  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Tab") setPlace(null);
    const at = activeRow ? enabled.indexOf(activeRow) : -1;
    const moves: Record<string, number> = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: enabled.length - 1 };
    const isHandled = e.key in moves || e.key === "Enter" || e.key === "Escape";
    if (!isHandled || e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      close();
      return;
    }
    if (e.key === "Enter") {
      if (activeRow) pick(activeRow);
      return;
    }
    const next = enabled[Math.min(Math.max(moves[e.key]!, 0), enabled.length - 1)];
    if (next) setActive(next.value);
  }

  return (
    <span className={block ? "mp mp-block" : "mp"} ref={rootRef}>
      <button type="button" className="mp-button" ref={buttonRef} disabled={disabled} aria-haspopup="listbox" aria-expanded={isOpen} aria-label={`${label}: ${shown}`} title={chosen?.name} onClick={() => (isOpen ? setPlace(null) : open())}>
        <span className="mp-name">{shown}</span>
        {provider && <span className="mp-provider">{provider}</span>}
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {place && (
        // Cancelled, so a <label> around the picker doesn't pass a row's click on to the button and reopen it.
        <div className="mp-pop" style={place} onClick={(e) => e.preventDefault()}>
          <input
            role="combobox" aria-label={label} aria-expanded="true" aria-controls={listId} aria-autocomplete="list"
            aria-activedescendant={activeRow ? optionId(activeRow) : undefined}
            value={query} placeholder="Search models" spellCheck={false} autoFocus
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(null);
            }}
            onKeyDown={onKeyDown}
          />
          <div className="mp-list" id={listId} role="listbox" aria-label={label}>
            {sections.map((section) => (
              <div key={section.id} role="group" aria-label={section.label ?? undefined}>
                {section.label && <div className="mp-group" aria-hidden="true">{section.label}</div>}
                {section.note && <div className="mp-note">{section.note}</div>}
                {section.rows.map((row) => (
                  <div
                    key={row.value} id={optionId(row)} role="option" className="mp-row" title={row.detail || undefined}
                    aria-selected={row.value === value} aria-disabled={row.disabled || undefined} data-active={row === activeRow || undefined}
                    ref={row === activeRow ? (node) => node?.scrollIntoView({ block: "nearest" }) : undefined}
                    onMouseDown={(e) => e.preventDefault()} onMouseMove={() => !row.disabled && setActive(row.value)} onClick={() => pick(row)}
                  >
                    <span className="mp-row-name">{row.name}</span>
                    {row.meta && <span className="mp-meta">{row.meta}</span>}
                  </div>
                ))}
                {section.more > 0 && <div className="mp-note">{`${section.more} more; type to narrow`}</div>}
              </div>
            ))}
            {sections.length === 0 && <div className="mp-note">No model matches.</div>}
          </div>
        </div>
      )}
    </span>
  );
}
