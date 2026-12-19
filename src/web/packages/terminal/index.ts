// The terminal package (docs/spec/terminal.md): draws a pane's tab of kind
// "terminal". The shell runs on desk, behind the guard and the owner's switch;
// with this package off, the panes show "The terminal is off." in its place.
import { definePackage } from "../../slots.tsx";
import { terminalCommands, terminalKeys } from "./keys.tsx";
import { TerminalTabTitle } from "./tab-title.tsx";
import { TerminalView } from "./view.tsx";

export const terminal = definePackage({
  id: "terminal",
  slots: { panel: { kind: "terminal", render: TerminalView }, "tab.label": { kind: "terminal", render: TerminalTabTitle }, command: terminalCommands, keybinding: terminalKeys },
});
