// browser_type (docs/spec/browser.md, "The tools" and "Credential fields"):
// typing into a field or pressing a key, with the owner's card in front of
// any field that looks like a credential field.
import { z } from "zod";
import type { ToolCtx, ToolDef, ToolResult } from "../types.ts";
import { cleanTitle, cleanUrl } from "./page-text.ts";
import type { BrowserChat } from "./sessions.ts";
import { acted, actionResult, type BrowserToolDeps, chatOf, effectLines, parser, ref, refSchema, resultOf, tabSchema, UNTRUSTED } from "./tool-parts.ts";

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
