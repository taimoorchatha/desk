// These UI packages show a loosened guard rail, which docs/principles.md 6
// keeps in view while it is off, so settings.json can't turn them off. "yolo"
// is one: a chat can stay in YOLO, and its badge and notices are how the owner
// sees that. So is "terminal", a shell outside the sandbox. Plain data, so the
// server can read it too (src/awareness/notes.ts).
export const SHOWS_GUARD_RAILS = ["guard-rails", "env-files", "yolo", "terminal"];
