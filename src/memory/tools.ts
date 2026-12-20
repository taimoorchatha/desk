// remember and forget: the model's door to saved memories (docs/spec/memory.md,
// decisions 7 and 8, kept by docs/spec/observational-memory.md, decision 9).
// Each asks the owner itself, as change_workspace does: a built-in allow row
// lets it start, then one card shows the note's exact text and has no
// "Always", so no answer on a card can stand in for the next one. Only the
// owner's folder switch (consent.ts, a guard rail) lets a save skip the card,
// and only for the chat's own folder; such a save is kept unreviewed, so it
// reaches no system prompt until the owner keeps it. Another chat's message
// never runs either: asks.ts refuses both (OWNER_ONLY).
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config.ts";
import { eventsOfTypes } from "../store/events.ts";
import type { EventData, ToolCtx, ToolDef, ToolResult } from "../types.ts";
import { savesWithoutAsking } from "./consent.ts";
import type { MemoryScope } from "./events.ts";
import { forgetMemory, memoriesFor, saveMemory, textProblem } from "./store.ts";

const rememberInput = z.object({ text: z.string(), scope: z.enum(["folder", "owner"]).optional() });
type RememberInput = z.infer<typeof rememberInput>;
const forgetInput = z.object({ id: z.string().min(1).max(100) });
type ForgetInput = z.infer<typeof forgetInput>;

const NOT_HERE: ToolResult = { output: "Memories can't be changed from here.", isError: true };

function parsed<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new Error(z.prettifyError(result.error));
  return result.data;
}

function chatsIn(scope: MemoryScope): string {
  return scope === "owner" ? "every chat" : `chats in ${scope.folder}`;
}

// What the calling chat pinned and runs on: the model saves are credited to,
// and whether every save asks (a chat pinned with askAlways reads untrusted text).
function chatOf(log: NonNullable<ToolCtx["log"]>, thread: string) {
  const events = eventsOfTypes(log.db, ["thread.created", "thread.model_changed"], thread);
  const created = events.find((event) => event.type === "thread.created");
  const data = created?.data as EventData["thread.created"] | undefined;
  let model = data?.model ?? "";
  for (const event of events) {
    if (event.type === "thread.model_changed") model = (event.data as EventData["thread.model_changed"]).model;
  }
  const pinned = data?.memory;
  const askAlways = pinned !== undefined && "askAlways" in pinned && pinned.askAlways === true;
  return { model, askAlways };
}

export const rememberTool: ToolDef<RememberInput> = {
  name: "remember",
  description:
    "Save a short note for later chats: a lasting fact about the owner or this project, such as how tests run. Use it " +
    "when the owner asks you to remember something. The owner approves the exact text. scope 'folder' (the default) is " +
    "for chats in this chat's folder; 'owner' is for every chat. At most 500 characters, and never a secret.",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", description: "The note, as later chats should read it" },
      scope: { type: "string", enum: ["folder", "owner"], description: "'folder' (default): chats in this folder; 'owner': every chat" },
    },
    required: ["text"],
  },
  parse: (input) => parsed(rememberInput, input),
  kind: "other",
  parallel: false,
  // It changes no file, so a step holding only a save snapshots nothing.
  checkpoint: false,
  title: (input) => (input.scope === "owner" ? "remember for every chat" : "remember for this folder"),
  async run(input, ctx) {
    const { log, ask } = ctx;
    if (!log || !ask) return NOT_HERE;
    // Refused before the card, so the owner is never asked about a note desk won't keep.
    const problem = textProblem(input.text);
    if (problem) return { output: problem, isError: true };
    const scope: MemoryScope = input.scope === "owner" ? "owner" : { folder: ctx.workspace };
    const chat = chatOf(log, ctx.thread);
    const permissionsFile = join(config.home, "permissions.json");
    const skipsCard = savesWithoutAsking(permissionsFile, { scope, askAlways: chat.askAlways });
    if (!skipsCard) {
      const reason = `Save this memory for ${chatsIn(scope)}? New chats will read it, word for word.`;
      const allowed = await ask({ tool: "remember", reason, summary: input.text, once: true });
      if (!allowed) return { output: "The owner didn't save this.", isError: true };
    }
    const by = { thread: ctx.thread, call: ctx.call ?? "", model: chat.model, asked: skipsCard ? ("rule" as const) : ("card" as const) };
    const result = saveMemory(log.db, log.node, log.clock, { text: input.text, scope, by, reviewed: !skipsCard });
    if ("refused" in result) return { output: result.refused, isError: true };
    const { id } = result.memory;
    if (skipsCard) {
      return {
        output:
          `Saved as ${id} for ${chatsIn(scope)}, without asking, under the owner's switch for this folder. ` +
          "It isn't checked yet: new chats find it only with recall until the owner keeps it.",
      };
    }
    return { output: `Saved as ${id} for ${chatsIn(scope)}. New chats will see it; this chat already has it.` };
  },
};

export const forgetTool: ToolDef<ForgetInput> = {
  name: "forget",
  description:
    "Forget a saved memory, by its id, so new chats no longer see it. Use it when the owner asks you to forget " +
    "something or a memory is wrong. The owner approves every forget.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "The memory's id, such as mem-3fa2c1" } },
    required: ["id"],
  },
  parse: (input) => parsed(forgetInput, input),
  kind: "other",
  parallel: false,
  checkpoint: false,
  title: (input) => `forget ${input.id}`,
  // No switch skips this card: removing "never push to main" quietly is the
  // harm a prompt-injected chat would want.
  async run(input, ctx) {
    const { log, ask } = ctx;
    if (!log || !ask) return NOT_HERE;
    // Only a memory this chat could read: another folder's ids stay unknown to it.
    const memory = memoriesFor(log.db, ctx.workspace).find((each) => each.id === input.id);
    if (!memory) return { output: `No memory with the id ${input.id} is saved for this chat's folder.`, isError: true };
    const reason = `Forget this memory for ${chatsIn(memory.scope)}? New chats won't see it; you can restore it in Settings → Memory.`;
    const allowed = await ask({ tool: "forget", reason, summary: memory.text, once: true });
    if (!allowed) return { output: "The owner didn't forget this.", isError: true };
    const result = forgetMemory(log.db, log.node, log.clock, input.id, { thread: ctx.thread, call: ctx.call ?? "" });
    if ("refused" in result) return { output: result.refused, isError: true };
    return { output: `Forgot ${input.id}. New chats won't see it; the owner can restore it in Settings → Memory.` };
  },
};
