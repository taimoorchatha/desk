// The command palette: Mod+K lists every command any package contributes, the
// text typed filters them, and Enter or a click runs one. It draws through the
// status slot, which every shell and page shows, and floats above them.
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { threadInUrl } from "../../keys.ts";
import { contributionsOf, definePackage, useRegistry, type Command, type StatusItemProps } from "../../slots.tsx";
import type { Store } from "../../store.ts";
import { OPEN_PALETTE, packageCommands, paletteCommands, paletteKeys } from "./commands.ts";
import "./palette.css";
import { isPaletteOpen, setPaletteOpen, subscribeToPalette } from "./state.ts";

function Palette({ store }: StatusItemProps) {
  const isOpen = useSyncExternalStore(subscribeToPalette, isPaletteOpen, isPaletteOpen);
  return isOpen ? <PaletteDialog store={store} /> : null;
}

const LIST_ID = "palette-list";
const optionId = (command: Command) => `palette-option-${command.id}`;

// A combobox: the caret stays in the filter, which is the only thing Tab can
// reach, and aria-activedescendant tells a screen reader which command the
// arrows have reached, so Enter always runs what was announced.
function PaletteDialog({ store }: { store: Store }) {
  // Hiding or showing a package changes the commands listed.
  useRegistry();
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState(0);
  // A command that asks for text, such as a new title, waits here for it.
  const [asking, setAsking] = useState<Command | null>(null);
  const [said, setSaid] = useState<{ text: string; isError: boolean } | null>(null);

  const input = useRef<HTMLInputElement>(null);
  // Threads can't be deleted, so a second Enter while New thread is still
  // starting must not leave a stray empty thread behind.
  const running = useRef(false);

  // The caret goes back where it was, such as the message box, on closing.
  // That place is read before the filter takes focus, so not with autoFocus,
  // which focuses during the commit, before any effect runs.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => before?.focus?.();
  }, []);

  const words = query.trim().toLowerCase();
  const contributed = (contributionsOf("command") as Command[]).filter((each) => each.id !== OPEN_PALETTE);
  const listed = [...contributed, ...packageCommands()];
  const shown = asking ? [] : listed.filter((each) => each.title.toLowerCase().includes(words));
  const highlighted = Math.min(chosen, shown.length - 1);
  const highlightedCommand = shown[highlighted];

  async function run(command: Command, args: string) {
    if (running.current) return;
    running.current = true;
    try {
      const answer = await command.run({ store, thread: threadInUrl() }, args);
      if (answer) return setSaid({ text: answer, isError: false });
      setPaletteOpen(false);
    } catch (error) {
      setSaid({ text: String(error), isError: true });
    } finally {
      running.current = false;
    }
  }

  function pick(command: Command) {
    setSaid(null);
    if (!command.ask) return void run(command, "");
    setAsking(command);
    setQuery("");
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      setPaletteOpen(false);
      return;
    }
    // The page behind is out of reach while the palette is open.
    if (e.key === "Tab") {
      e.preventDefault();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setChosen(Math.max(0, Math.min(shown.length - 1, highlighted + step)));
      return;
    }
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (asking) return void run(asking, query);
    if (highlightedCommand) pick(highlightedCommand);
  }

  return (
    <div className="palette-backdrop" onMouseDown={() => setPaletteOpen(false)}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Commands" onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <input
          ref={input}
          role="combobox"
          aria-expanded={shown.length > 0}
          aria-controls={LIST_ID}
          aria-activedescendant={highlightedCommand ? optionId(highlightedCommand) : undefined}
          value={query}
          placeholder={asking?.ask ?? "Type a command"}
          aria-label={asking?.ask ?? "Filter commands"}
          onChange={(e) => {
            setQuery(e.target.value);
            setChosen(0);
          }}
        />
        {/* A live region is announced only if it was there before its words. */}
        <p className="palette-note" role="status">
          {said && !said.isError ? said.text : ""}
        </p>
        {said?.isError && (
          <p className="error" role="alert">
            {said.text}
          </p>
        )}
        {/* A press on an option mustn't take the caret out of the filter. */}
        <ul id={LIST_ID} role="listbox" aria-label="Commands" onMouseDown={(e) => e.preventDefault()}>
          {shown.map((command, i) => (
            <li key={command.id} id={optionId(command)} role="option" aria-selected={i === highlighted} onClick={() => pick(command)}>
              {command.title}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export const palette = definePackage({
  id: "palette",
  slots: { command: paletteCommands, keybinding: paletteKeys, status: { render: Palette } },
});
