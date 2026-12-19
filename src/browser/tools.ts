// The agent's browser tools (docs/spec/browser.md, "The tools"). Each one
// checks the model's input, asks the chat's browser (sessions.ts) to act, and
// turns the host's answer into text the model reads as page content
// (tool-parts.ts).
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config.ts";
import { needsNetwork } from "../permissions/browser.ts";
import { loadBrowserPorts } from "../permissions/rules.ts";
import type { ToolCtx, ToolDef, ToolImage, ToolResult } from "../types.ts";
import { cleanTitle, cleanUrl, framePage, newMarker } from "./page-text.ts";
import { createSessions, type BrowserChat, type Sessions } from "./sessions.ts";
import { saveDownloadTool, uploadTool } from "./file-tools.ts";
import { actionResult, type BrowserToolDeps, chatOf, effectLines, effectsSchema, failed, parser, ref, refSchema, resultOf, sizeText, type Tab, tabSchema, UNTRUSTED, urlRefusal, withTab } from "./tool-parts.ts";

export type { BrowserToolDeps };

let shared: Sessions | undefined;
// Made on the first browser call, not on import: making it ends any hosts a
// crash left behind, which only desk itself should do.
export function browserSessions(): Sessions {
  shared ??= createSessions();
  return shared;
}

// ---------- browser_navigate ----------

const navigateInput = z
  .object({ url: z.string().min(1).max(4096).optional(), go: z.enum(["back", "forward", "reload"]).optional() })
  .strict()
  .refine((input) => (input.url === undefined) !== (input.go === undefined), "give url, or go");
type NavigateInput = z.infer<typeof navigateInput>;

// The host leaves status out when the address started a download instead of a page.
const navigated = withTab({ status: z.number().int().nullable().optional() }).extend(effectsSchema.shape);

export function navigateTool(deps: BrowserToolDeps): ToolDef<NavigateInput> {
  return {
    name: "browser_navigate",
    description:
      "Open a page in this chat's own browser, which starts empty, or go back, forward or reload. Takes http:, " +
      "https: and file: URLs; file: pages must be inside the workspace, and localhost and private addresses are " +
      `closed. Then read the page with browser_read, which costs far less than a screenshot. ${UNTRUSTED}`,
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "The page to open" },
        go: { type: "string", enum: ["back", "forward", "reload"], description: "Instead of url: move in this tab's history" },
      },
    },
    parse: parser(navigateInput),
    kind: "other",
    parallel: false,
    checkpoint: false,
    title: (input) => (input.url ? `open ${input.url}` : `go ${input.go}`),
    async run(input, ctx) {
      const chat = chatOf(ctx, deps, needsNetwork("browser_navigate", input.url));
      const refusal = input.url === undefined ? undefined : urlRefusal(input.url, ctx, chat.localPorts);
      if (refusal) return { output: refusal, isError: true };
      const args = input.url === undefined ? { go: input.go } : { url: input.url };
      const parsed = resultOf(navigated, await deps.sessions().call(chat, "navigate", args));
      if (!parsed.ok) return parsed.result;
      const { status, tab } = parsed.value;
      if (status === undefined) return actionResult(parsed.note, "That started a download instead of opening a page.", tab, effectLines(parsed.value));
      const action = input.go ? { back: "Went back", forward: "Went forward", reload: "Reloaded the page" }[input.go] : "Opened the page";
      const own = `${action}${status === null ? "" : ` (status ${status})`}.`;
      return actionResult(parsed.note, own, tab, effectLines(parsed.value));
    },
  };
}

// ---------- browser_click ----------

const clickInput = z
  .object({
    ref: ref.optional(),
    x: z.number().int().min(0).max(1279).optional(),
    y: z.number().int().min(0).max(799).optional(),
    double: z.boolean().optional(),
    button: z.enum(["left", "right", "middle"]).optional(),
  })
  .strict()
  .refine((input) => {
    const byRef = input.ref !== undefined && input.x === undefined && input.y === undefined;
    const byPoint = input.ref === undefined && input.x !== undefined && input.y !== undefined;
    return byRef || byPoint;
  }, "give ref, or x and y");
type ClickInput = z.infer<typeof clickInput>;

// What a click or typing caused, and the tab it left the agent on.
const acted = withTab({}).extend(effectsSchema.shape);

export function clickTool(deps: BrowserToolDeps): ToolDef<ClickInput> {
  return {
    name: "browser_click",
    description:
      "Click an element of the current page by its ref from browser_read, or a point of the 1280×800 viewport, " +
      `which is the same pixels as a viewport screenshot. Says whether the page moved, opened a tab or started a download. ${UNTRUSTED}`,
    inputSchema: {
      type: "object",
      properties: {
        ref: refSchema,
        x: { type: "integer", minimum: 0, maximum: 1279, description: "Instead of ref: pixels from the viewport's left" },
        y: { type: "integer", minimum: 0, maximum: 799, description: "Instead of ref: pixels from the viewport's top" },
        double: { type: "boolean", description: "A double click" },
        button: { type: "string", enum: ["left", "right", "middle"] },
      },
    },
    parse: parser(clickInput),
    kind: "other",
    parallel: false,
    checkpoint: false,
    title: (input) => `click ${input.ref ?? `${input.x}, ${input.y}`}`,
    async run(input, ctx) {
      const parsed = resultOf(acted, await deps.sessions().call(chatOf(ctx, deps, false), "click", input));
      if (!parsed.ok) return parsed.result;
      const own = `Clicked ${input.ref ?? `at ${input.x}, ${input.y}`}.`;
      return actionResult(parsed.note, own, parsed.value.tab, effectLines(parsed.value));
    },
  };
}

// ---------- browser_type ----------

const KEYS = ["Enter", "Tab", "Shift+Tab", "Escape", "Backspace", "Delete", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"] as const;

// Strict, so the model can't send the owner's approval (approvedField) itself.
const typeInput = z
  .object({ ref: ref.optional(), text: z.string().max(10_000).optional(), key: z.enum(KEYS).optional() })
  .strict()
  .refine((input) => {
    const typesText = input.ref !== undefined && input.text !== undefined;
    const pressesKey = input.ref === undefined && input.text === undefined && input.key !== undefined;
    return typesText || pressesKey;
  }, "give ref and text, ref and text and key, or key alone");
type TypeInput = z.infer<typeof typeInput>;

const asked = z.object({ ask: z.object({ field: z.string().max(1_000), site: z.string().max(4_096) }), tab: tabSchema.nullable() });

const CREDENTIAL_ASK =
  "The model wants to type into a field that looks like a credential field (a password, PIN, card, key or code). " +
  "Allow it only if you want this text in that field, on that site.";

async function typeAfterAsking(input: TypeInput & { ref: string; text: string }, ctx: ToolCtx, deps: BrowserToolDeps, chat: BrowserChat, ask: z.infer<typeof asked>): Promise<ToolResult> {
  const field = cleanTitle(ask.ask.field);
  const site = cleanUrl(ask.ask.site);
  const notTyped = (why: string) => ({ ...actionResult(undefined, why, ask.tab, [`The field: ${field}`, `The site: ${site}`]), isError: true });
  if (!ctx.ask) return notTyped("That field looks like a credential field, and this chat can't ask the owner from here, so desk typed nothing.");
  const summary = [`field: ${field}`, `site: ${site}`, `text: ${input.text}`].join("\n");
  const allowed = await ctx.ask({ tool: "browser_type", reason: CREDENTIAL_ASK, summary, once: true });
  if (!allowed) return notTyped("The owner didn't allow typing into that field (denied, stopped, or desk restarted while asking), so desk typed nothing.");
  const approved = { ref: input.ref, text: input.text, key: input.key, approvedField: ask.ask.field, approvedSite: ask.ask.site };
  const call = await deps.sessions().call(chat, "type", approved);
  const again = call.ok ? asked.safeParse(call.result) : undefined;
  // The host types only while the field and its site still match the card.
  if (again?.success) return notTyped("The field or its site changed while the owner answered, so desk typed nothing. Read the page and try again.");
  const parsed = resultOf(acted, call);
  if (!parsed.ok) return parsed.result;
  return actionResult(parsed.note, `The owner allowed it, and desk typed into ${input.ref}.`, parsed.value.tab, [`The field: ${field}`, ...effectLines(parsed.value)]);
}

export function typeTool(deps: BrowserToolDeps): ToolDef<TypeInput> {
  return {
    name: "browser_type",
    description:
      "Type text into a field by its ref from browser_read (on a select it picks the option with that label), then " +
      "press key if given; or press key alone. desk refuses password, one-time-code and payment fields: ask the " +
      `owner to do those steps. A field that looks like another credential field asks the owner first. ${UNTRUSTED}`,
    inputSchema: {
      type: "object",
      properties: {
        ref: refSchema,
        text: { type: "string", description: "The text to type, replacing what the field holds" },
        key: { type: "string", enum: [...KEYS], description: "A key to press after the text, or alone" },
      },
    },
    parse: parser(typeInput),
    kind: "other",
    parallel: false,
    checkpoint: false,
    title: (input) => (input.ref ? `type into ${input.ref}` : `press ${input.key}`),
    async run(input, ctx) {
      const chat = chatOf(ctx, deps, false);
      const args = input.ref === undefined ? { key: input.key } : input;
      const call = await deps.sessions().call(chat, "type", args);
      const ask = call.ok ? asked.safeParse(call.result) : undefined;
      if (ask?.success && input.ref !== undefined && input.text !== undefined) {
        const result = await typeAfterAsking({ ...input, ref: input.ref, text: input.text }, ctx, deps, chat, ask.data);
        return call.note ? { ...result, output: `${call.note}\n\n${result.output}` } : result;
      }
      const parsed = resultOf(acted, call);
      if (!parsed.ok) return parsed.result;
      const own = input.ref ? `Typed into ${input.ref}${input.key ? ` and pressed ${input.key}` : ""}.` : `Pressed ${input.key}.`;
      return actionResult(parsed.note, own, parsed.value.tab, effectLines(parsed.value));
    },
  };
}

// ---------- browser_read ----------

const readInput = z.object({ as: z.enum(["snapshot", "text"]), ref: ref.optional(), depth: z.number().int().min(1).max(30).optional() }).strict();
type ReadInput = z.infer<typeof readInput>;
const readResult = withTab({ url: z.string().max(5_000), content: z.string().max(100_000) });

export function readTool(deps: BrowserToolDeps): ToolDef<ReadInput> {
  return {
    name: "browser_read",
    description:
      "Read the current page: as snapshot, its accessibility tree with a ref for each element to click or type " +
      "into; as text, its visible text. ref reads one part, depth limits how deep a snapshot goes. Far cheaper " +
      `than a screenshot. Values of password, one-time-code and payment fields show as (hidden by desk). ${UNTRUSTED}`,
    inputSchema: {
      type: "object",
      properties: {
        as: { type: "string", enum: ["snapshot", "text"] },
        ref: { ...refSchema, description: "Read only this element and what is inside it" },
        depth: { type: "integer", minimum: 1, maximum: 30, description: "How many levels of a snapshot to read" },
      },
      required: ["as"],
    },
    parse: parser(readInput),
    kind: "read",
    parallel: true,
    checkpoint: false,
    title: (input) => `read the page${input.ref ? ` (${input.ref})` : ""}`,
    async run(input, ctx) {
      const parsed = resultOf(readResult, await deps.sessions().call(chatOf(ctx, deps, false), "read", input));
      if (!parsed.ok) return parsed.result;
      const { url, content, tab } = parsed.value;
      const page = framePage({ url, tab: tab?.id ?? "none", marker: newMarker(), content });
      return { output: [parsed.note, page].filter(Boolean).join("\n\n") };
    },
  };
}

// ---------- browser_screenshot ----------

const IMAGE_CAP = 150_000;
const VIEWPORT = { width: 1280, height: 800 };

// A JPEG's size, from its first frame header; undefined for anything else.
export function jpegSize(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let at = 2;
  while (at + 9 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    // C4, C8 and CC share the range but aren't frame headers.
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return undefined;
}

// The image is stored and sent in every later request, so the host's word for
// it isn't taken: it must really be a JPEG, within the viewport and the cap.
export function checkedImage(base64: string): ToolImage | undefined {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length > (IMAGE_CAP * 4) / 3 + 4) return undefined;
  const bytes = Buffer.from(base64, "base64");
  const size = jpegSize(bytes);
  const fits = size !== undefined && size.width > 0 && size.height > 0 && size.width <= VIEWPORT.width && size.height <= VIEWPORT.height;
  if (!fits || bytes.length > IMAGE_CAP) return undefined;
  return { mediaType: "image/jpeg", data: bytes.toString("base64"), width: size.width, height: size.height };
}

const screenshotInput = z.object({ ref: ref.optional() }).strict();
type ScreenshotInput = z.infer<typeof screenshotInput>;
const screenshotResult = withTab({ jpeg: z.string().optional(), tooDetailed: z.literal(true).optional() });
const TOO_DETAILED = "This page is too detailed to send as a screenshot; read it instead.";

export function screenshotTool(deps: BrowserToolDeps): ToolDef<ScreenshotInput> {
  return {
    name: "browser_screenshot",
    description:
      "Take one JPEG of the current tab's 1280×800 viewport, or of one element by ref. Costs about 1,334 tokens, " +
      `and a chat keeps at most 20, so read the page with browser_read when text will do. ${UNTRUSTED}`,
    inputSchema: { type: "object", properties: { ref: { ...refSchema, description: "Only this element" } } },
    parse: parser(screenshotInput),
    kind: "read",
    parallel: true,
    checkpoint: false,
    title: (input) => `screenshot${input.ref ? ` of ${input.ref}` : ""}`,
    async run(input, ctx) {
      const parsed = resultOf(screenshotResult, await deps.sessions().call(chatOf(ctx, deps, false), "screenshot", input));
      if (!parsed.ok) return parsed.result;
      const { jpeg, tab } = parsed.value;
      if (jpeg === undefined) return actionResult(parsed.note, TOO_DETAILED, tab, []);
      const image = checkedImage(jpeg);
      if (!image) return failed(parsed.note, "The browser sent a screenshot desk couldn't check as a JPEG within 1280×800 and 150 KB, so desk dropped it.");
      const own = input.ref
        ? `A screenshot of ${input.ref} only (${image.width}×${image.height}). Click it by ref, not by this image's pixels.`
        : `A screenshot of the viewport (${image.width}×${image.height}). Its pixels are the x and y browser_click takes.`;
      return { ...actionResult(parsed.note, own, tab, []), images: [image] };
    },
  };
}

// ---------- browser_tabs ----------

const tabId = z.string().regex(/^t([1-9]|10)$/, "a tab id, t1 to t10");
const tabsInput = z
  .object({ action: z.enum(["list", "new", "switch", "close"]), tab: tabId.optional(), url: z.string().min(1).max(4096).optional() })
  .strict()
  .refine((input) => input.url === undefined || input.action === "new", "url goes only with new")
  .refine((input) => input.tab !== undefined || input.action !== "switch", "switch needs tab")
  .refine((input) => input.tab === undefined || input.action === "switch" || input.action === "close", "tab goes only with switch or close");
type TabsInput = z.infer<typeof tabsInput>;

const tabsResult = withTab({
  tabs: z.array(z.object({ id: tabId, url: z.string().max(5_000), title: z.string().max(5_000) })).max(10),
  current: z.string().max(10),
});

export function tabsTool(deps: BrowserToolDeps): ToolDef<TabsInput> {
  return {
    name: "browser_tabs",
    description:
      "List this chat's browser tabs, open a new one (with url, it opens that page by the same rules as " +
      `browser_navigate), switch to one, or close one (the current tab if tab is left out). At most 10. ${UNTRUSTED}`,
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "new", "switch", "close"] },
        tab: { type: "string", description: "The tab to switch to or close, t1 to t10" },
        url: { type: "string", description: "With new: the page to open in it" },
      },
      required: ["action"],
    },
    parse: parser(tabsInput),
    kind: "other",
    parallel: false,
    checkpoint: false,
    title: (input) => `${input.action} tab${input.tab ? ` ${input.tab}` : ""}${input.url ? ` ${input.url}` : ""}`,
    async run(input, ctx) {
      const chat = chatOf(ctx, deps, needsNetwork("browser_tabs", input.url));
      const refusal = input.url === undefined ? undefined : urlRefusal(input.url, ctx, chat.localPorts);
      if (refusal) return { output: refusal, isError: true };
      const parsed = resultOf(tabsResult, await deps.sessions().call(chat, "tabs", input));
      if (!parsed.ok) return parsed.result;
      const { tabs, current, tab } = parsed.value;
      const own = {
        list: `${tabs.length} tab${tabs.length === 1 ? " is" : "s are"} open.`,
        new: "Opened a new tab.",
        switch: `Switched to ${input.tab}.`,
        close: `Closed ${input.tab ?? "the tab that was current"}.`,
      }[input.action];
      const lines = tabs.map((t) => `${t.id}${t.id === current ? " (current)" : ""}: ${cleanUrl(t.url)} "${cleanTitle(t.title)}"`);
      return actionResult(parsed.note, own, tab, lines);
    },
  };
}

// ---------- browser_console and browser_network ----------

// Room in the frame for the entries, under page-text's cap of 20,000
// characters, so the newest entries and the tab line are never cut.
const ENTRIES_ROOM = 18_000;

// The newest entries that fit; the oldest go first.
function newestThatFit(lines: string[]): string[] {
  let used = 0;
  let start = lines.length;
  while (start > 0 && used + lines[start - 1]!.length + 1 <= ENTRIES_ROOM) {
    start -= 1;
    used += lines[start]!.length + 1;
  }
  return lines.slice(start);
}

// An entry is one line, so a message can't pose as several entries.
const flat = (text: string) => text.replace(/[\s\u0085\u2028\u2029]+/g, " ").trim();

function entriesResult(note: string | undefined, kind: string, numbers: number[], lines: string[], tab: Tab | null): ToolResult {
  if (lines.length === 0) return actionResult(note, `No ${kind} entries${tab ? ` in ${tab.id}` : ""} since then.`, tab, []);
  const kept = newestThatFit(lines);
  const left = lines.length - kept.length;
  const cut = left > 0 ? ` The ${left} oldest were left out to fit.` : "";
  const own = `${kept.length} ${kind} entr${kept.length === 1 ? "y" : "ies"}, oldest first.${cut} Pass after: ${numbers.at(-1)} next time for newer ones only.`;
  return actionResult(note, own, tab, kept);
}

const consoleInput = z.object({ after: z.number().int().min(0).optional(), errorsOnly: z.boolean().optional() }).strict();
type ConsoleInput = z.infer<typeof consoleInput>;
const consoleResult = withTab({ entries: z.array(z.object({ n: z.number().int(), type: z.string().max(100), text: z.string().max(2_000) })).max(200) });

export function consoleTool(deps: BrowserToolDeps): ToolDef<ConsoleInput> {
  return {
    name: "browser_console",
    description: `Read the current tab's console: its newest 50 entries, each numbered. after skips entries up to that number; errorsOnly keeps errors. ${UNTRUSTED}`,
    inputSchema: {
      type: "object",
      properties: {
        after: { type: "integer", minimum: 0, description: "Only entries numbered after this" },
        errorsOnly: { type: "boolean", description: "Only errors" },
      },
    },
    parse: parser(consoleInput),
    kind: "read",
    parallel: true,
    checkpoint: false,
    title: () => "read the console",
    async run(input, ctx) {
      const parsed = resultOf(consoleResult, await deps.sessions().call(chatOf(ctx, deps, false), "console", input));
      if (!parsed.ok) return parsed.result;
      const { entries, tab } = parsed.value;
      const lines = entries.map((e) => `#${e.n} ${flat(e.type)}: ${flat(e.text)}`);
      return entriesResult(parsed.note, "console", entries.map((e) => e.n), lines, tab);
    },
  };
}

const networkInput = z.object({ after: z.number().int().min(0).optional(), failedOnly: z.boolean().optional() }).strict();
type NetworkInput = z.infer<typeof networkInput>;
const networkEntry = z.object({
  n: z.number().int(),
  method: z.string().max(500),
  url: z.string().max(2_000),
  type: z.string().max(100),
  status: z.number().int().nullable(),
  size: z.number().int().nullable(),
  failed: z.string().max(2_000).optional(),
});
const networkResult = withTab({ entries: z.array(networkEntry).max(300) });

function networkLine(e: z.infer<typeof networkEntry>): string {
  const outcome = e.failed !== undefined ? `failed (${flat(e.failed)})` : String(e.status ?? "no status");
  const size = e.size === null ? "" : ` ${sizeText(e.size)}`;
  // A page picks its own methods, so a long one is cut rather than refused.
  return `#${e.n} ${flat(e.method).slice(0, 20)} ${outcome} ${flat(e.type)}${size} ${flat(e.url)}`;
}

export function networkTool(deps: BrowserToolDeps): ToolDef<NetworkInput> {
  return {
    name: "browser_network",
    description:
      "Read the current tab's requests: its newest 100, each numbered, with method, status, type, size and the URL " +
      `without its query. Never headers, cookies or bodies. after skips entries up to that number; failedOnly keeps failures. ${UNTRUSTED}`,
    inputSchema: {
      type: "object",
      properties: {
        after: { type: "integer", minimum: 0, description: "Only requests numbered after this" },
        failedOnly: { type: "boolean", description: "Only failed requests and statuses of 400 or more" },
      },
    },
    parse: parser(networkInput),
    kind: "read",
    parallel: true,
    checkpoint: false,
    title: () => "read the network",
    async run(input, ctx) {
      const parsed = resultOf(networkResult, await deps.sessions().call(chatOf(ctx, deps, false), "network", input));
      if (!parsed.ok) return parsed.result;
      const { entries, tab } = parsed.value;
      return entriesResult(parsed.note, "network", entries.map((e) => e.n), entries.map(networkLine), tab);
    },
  };
}

// ---------- browser_close ----------

const closeInput = z.object({}).strict();

export function closeTool(deps: BrowserToolDeps): ToolDef<Record<string, never>> {
  return {
    name: "browser_close",
    description: "Close this chat's browser, its tabs and everything it holds. The next browser call starts a new, empty one.",
    inputSchema: { type: "object", properties: {} },
    parse: parser(closeInput),
    kind: "other",
    parallel: false,
    checkpoint: false,
    title: () => "close the browser",
    async run(_input, ctx) {
      const sessions = deps.sessions();
      if (sessions.hostPid(ctx.thread) === undefined) return { output: "No browser is open in this chat." };
      await sessions.close(ctx.thread, "the agent closed it");
      return { output: "Closed the browser. The next browser call starts a new, empty one." };
    },
  };
}

const defaultDeps: BrowserToolDeps = { sessions: browserSessions, localPorts: () => loadBrowserPorts(join(config.home, "permissions.json")) };

export function createBrowserTools(deps: BrowserToolDeps): ToolDef[] {
  const pages = [navigateTool(deps), clickTool(deps), typeTool(deps), readTool(deps), screenshotTool(deps)];
  const browser = [tabsTool(deps), consoleTool(deps), networkTool(deps), closeTool(deps)];
  return [...pages, ...browser, saveDownloadTool(deps), uploadTool(deps)];
}

export const browserTools: ToolDef[] = createBrowserTools(defaultDeps);
