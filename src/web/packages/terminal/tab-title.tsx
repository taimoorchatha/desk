// The words on a terminal's tab: the title its program set, else the folder's
// name. Plain text, so a title can't be anything but words (docs/spec/terminal.md, decision 8).
import type { TabTitleProps } from "../../slots.tsx";
import { useTerminalMarks } from "./osc.ts";

export function TerminalTabTitle({ id, name }: TabTitleProps) {
  const { title } = useTerminalMarks(id);
  return <>{`>_ ${title || name}`}</>;
}
