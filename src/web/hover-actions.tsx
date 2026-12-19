// A message with its actions (Copy, Redact, Branch from here, what it cost).
// They stay out of sight until the message is hovered or holds the keyboard
// focus, so the conversation is what shows. They are never removed from the
// page, so Tab and a screen reader reach them as before; where there is no
// hover (a touch screen, a narrow window), "⋯" shows them.
import { useState, type ReactNode } from "react";
import "./hover-actions.css";

type Props = { actions: ReactNode; children: ReactNode; className?: string };

export function WithActions({ actions, children, className = "msg" }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`${className} with-actions${open ? " open" : ""}`}>
      {children}
      <div className="actions">{actions}</div>
      <button className="more" aria-label="Show actions" aria-expanded={open} onClick={() => setOpen(!open)}>⋯</button>
    </div>
  );
}
