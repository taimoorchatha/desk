// Hidden characters on approval cards (audit B-6): shown as escapes, with a line saying so.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { EventData, StoredEvent } from "../../src/types.ts";
import { HiddenNote, hasHidden, Shown } from "../../src/web/hidden.tsx";
import { askDraft } from "../../src/web/packages/machines/ask.tsx";
import { PeerApproval } from "../../src/web/packages/peers/cards.tsx";
import { approvals } from "../../src/web/packages/safety/approvals.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";

const ApprovalCard = (approvals.slots!["message.renderer"] as { render: any }).render;
const NOTE = "This text holds hidden characters";

function asked(thread: string, data: Partial<EventData["perm.asked"]>): StoredEvent {
  const full = { executionId: "x1", callId: "c1", askId: "k1", tool: "run_command", reason: "", summary: "", asks: [], ...data };
  return { id: "e1", origin: "n", originSeq: 1, thread, type: "perm.asked", v: 1, at: "1", epoch: 0, data: full, cursor: 1 };
}

function card(Card: any, event: StoredEvent) {
  const store = createStore();
  return renderToStaticMarkup(
    <StoreContext.Provider value={store}>
      <Card event={event} events={[event]} store={store} />
    </StoreContext.Provider>,
  );
}

test("bidi, zero-width and tag characters show as highlighted escapes; newline and tab stay", () => {
  const html = renderToStaticMarkup(<Shown text={"rm -rf /tmp/x\u202E\u200B\u{E0041}\n\tok"} />);
  expect(html).toBe(
    'rm -rf /tmp/x<mark class="hidden-char">[U+202E]</mark><mark class="hidden-char">[U+200B]</mark>' +
      '<mark class="hidden-char">[U+E0041]</mark>\n\tok',
  );
});

test("the note shows only when some text holds a hidden character", () => {
  expect(renderToStaticMarkup(<HiddenNote texts={["plain", "also\tplain\n"]} />)).toBe("");
  expect(renderToStaticMarkup(<HiddenNote texts={["plain", "a\u2066b"]} />)).toContain(NOTE);
});

// The sweep uses Unicode's own properties, so a character class written by
// hand can't drift from what draws as nothing or as a blank.
test("every default-ignorable code point, odd space and blank glyph counts as hidden", () => {
  const drawsNothing = /\p{Default_Ignorable_Code_Point}|\p{White_Space}/u;
  const blankGlyphs = [0x2800, 0x1d159];
  const missed: string[] = [];
  for (let code = 0; code <= 0x10ffff; code++) {
    const isSurrogate = code >= 0xd800 && code <= 0xdfff;
    if (isSurrogate) continue;
    const char = String.fromCodePoint(code);
    if (char === " " || char === "\n" || char === "\t") continue;
    const shouldHide = drawsNothing.test(char) || blankGlyphs.includes(code);
    if (shouldHide && !hasHidden(char)) missed.push(code.toString(16));
  }
  expect(missed).toEqual([]);
  expect(hasHidden(" plain ascii\n\t~")).toBe(false);
});

test("both cards show the tool name's hidden characters and say so", () => {
  const tool = "write_file‮elif_daer";
  const peer = { sender: "A", title: "Planner", workspace: "/w", trusted: false };
  for (const html of [card(ApprovalCard, asked("t1", { tool, summary: "a.txt" })), card(PeerApproval, asked("B", { tool, peer, once: true }))]) {
    expect(html).toContain('write_file<mark class="hidden-char">[U+202E]</mark>elif_daer needs your approval.');
    expect(html).not.toContain("‮");
    expect(html).toContain(NOTE);
  }
});

test("the approval card shows a command's hidden characters and says so", () => {
  const html = card(ApprovalCard, asked("t1", { summary: "echo safe\u202E;hs.lave", asks: ["echo safe\u202E;hs.lave"] }));
  expect(html).toContain('<pre>echo safe<mark class="hidden-char">[U+202E]</mark>;hs.lave</pre>');
  expect(html).not.toContain("\u202E");
  expect(html).toContain(NOTE);
  expect(card(ApprovalCard, asked("t1", { summary: "ls" }))).not.toContain(NOTE);
});

test("the change_workspace card shows hidden characters in its folders", () => {
  const html = card(ApprovalCard, asked("t1", { tool: "change_workspace", summary: "from /w\nto /w/\u200Bsecrets", once: true }));
  expect(html).toContain('to /w/<mark class="hidden-char">[U+200B]</mark>secrets');
  expect(html).toContain(NOTE);
  // A combining grapheme joiner draws nothing, so this folder reads exactly like /w/proj.
  const joiner = card(ApprovalCard, asked("t1", { tool: "change_workspace", summary: "from /w\nto /w/proj͏", once: true }));
  expect(joiner).toContain('to /w/proj<mark class="hidden-char">[U+034F]</mark>');
});

test("the peer card shows hidden characters in the message and in the sending chat's title", () => {
  const peer = { sender: "A", title: "Plan\u202Ener", workspace: "/w", trusted: false };
  const html = card(PeerApproval, asked("B", { summary: "curl x\u200B", peer, once: true }));
  expect(html).toContain('chat Plan<mark class="hidden-char">[U+202E]</mark>ner');
  expect(html).toContain('curl x<mark class="hidden-char">[U+200B]</mark>');
  expect(html).toContain(NOTE);
});

test("the setup draft still strips what the helper shows", () => {
  const step = { title: "in\u202Estall", commands: ["ls\u200B"] } as any;
  expect(askDraft(step, "")).toContain("failed: install.");
  expect(askDraft(step, "")).toContain("\nls\n");
});
