// The quiet line a chat with chats under it carries in the sidebar: "▸ 3 chats ·
// 1 running", which unfolds them. A "!" shows on the top visible row of a
// family where anyone needs the owner, so a folded tree never hides an ask.
import { familyText, type Family } from "./tree.ts";
import "./children.css";

type LineProps = { family: Family; level: number; isOpen: boolean; onToggle: () => void };

export function FamilyLine({ family, level, isOpen, onToggle }: LineProps) {
  return (
    <li className="child-line" style={{ paddingLeft: indentOf(level) }}>
      <button aria-expanded={isOpen} onClick={onToggle}>
        {isOpen ? "▾" : "▸"} {familyText(family)}
      </button>
    </li>
  );
}

// Rows indent one step a level, and deeper than three levels stay put.
const MAX_LEVEL = 3;
const STEP = 14;
export const indentOf = (level: number) => 8 + Math.min(level, MAX_LEVEL) * STEP;

export function NeedsYouMark() {
  return (
    <span className="child-needs" title="Needs you">
      !<span className="visually-hidden"> needs you</span>
    </span>
  );
}
