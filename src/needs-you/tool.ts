// needs_you: the model, or an agent through desk's MCP server, says in a typed
// call what it needs from the owner, so desk marks the chat with that one next
// step instead of guessing it from the reply's prose (issue #140). It writes a
// needs.you event into the chat; the owner's next message clears it, and so
// does a call with need "none".
import { z } from "zod";
import { appendEvent } from "../store/events.ts";
import type { EventData, ToolDef } from "../types.ts";

export const NEXT_MAX = 120;
const NEEDS = ["approval", "answer", "sign-in", "review", "none"] as const;

// The next step is one line of plain words, whatever the model sent.
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const needsYouInput = z
  .object({ need: z.enum(NEEDS), next: z.string().optional() })
  .transform((input) => ({ need: input.need, next: oneLine(input.next ?? "") }))
  .refine((input) => input.need === "none" || input.next !== "", { message: "next says what the owner should do; it can't be empty" })
  .refine((input) => input.next.length <= NEXT_MAX, { message: `next is at most ${NEXT_MAX} characters` });
type NeedsYouInput = z.infer<typeof needsYouInput>;

export const needsYouTool: ToolDef<NeedsYouInput> = {
  name: "needs_you",
  description:
    "Tell the owner you need them, and for what, so desk marks this chat in their list with the one thing to do. " +
    "Call it right before you stop to wait on the owner: for an approval of a plan or change, an answer to a " +
    "question, a sign-in only they can do, or a review of finished work. Put that one step in next, in a few " +
    'words, such as "reply yes to both" or "sign in to the dashboard". The owner\'s next message clears it; ' +
    'call it with need "none" if you stop needing them before that. Not for tool approvals: desk asks those itself.',
  inputSchema: {
    type: "object",
    properties: {
      need: { enum: [...NEEDS], description: 'What you need from the owner; "none" once you no longer need them' },
      next: { type: "string", maxLength: NEXT_MAX, description: "The one step the owner should take, in a few words" },
    },
    required: ["need"],
  },
  parse(input) {
    const result = needsYouInput.safeParse(input);
    if (!result.success) throw new Error(z.prettifyError(result.error));
    return result.data;
  },
  kind: "other",
  parallel: false,
  checkpoint: false,
  title: (input) => (input.need === "none" ? "no longer needs you" : `needs you: ${input.next}`),
  async run(input, ctx) {
    const { log } = ctx;
    if (!log) return { output: "desk can't mark this chat from here.", isError: true };
    const data: EventData["needs.you"] = input.need === "none" ? { need: "none" } : { need: input.need, next: input.next };
    if (ctx.call) data.call = ctx.call;
    log.publish(appendEvent(log.db, log.node, log.clock, { thread: ctx.thread, type: "needs.you", data }));
    if (input.need === "none") return { output: "desk no longer shows that this chat needs the owner." };
    return { output: `desk shows the owner "Needs you: ${input.next}" on this chat until they reply. Stop here and wait for them.` };
  },
};
