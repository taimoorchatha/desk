// Continuing an imported record (docs/spec/import.md, decision 4). The record
// stays read-only; continuing makes a new, ordinary desk chat on the model the
// owner picks, linked to it by `continues`, whose first request is
// [owner's text, transcript]. The record's events are read once, here, when
// the owner asks: never on a model request's path (invariant 5).
import { dirname } from "node:path";
import { z } from "zod";
import { isYoloOffered } from "../awareness/notes.ts";
import { modelFacts } from "../awareness/prompt.ts";
import { badRequest, type HttpDeps, readBody } from "../http/routes.ts";
import { newThreadDefaults, newThreadTools, settingsFile } from "../http/settings.ts";
import { chooseStart, listModelsQuickly, type Start } from "../http/thread-provider.ts";
import { ANTHROPIC, providerOf } from "../llm/providers.ts";
import { YOLO_DEFAULTS } from "../permissions/rules.ts";
import { builtinSections, composeSystem } from "../prompt/sections.ts";
import { type Defaults, effortFor, readSettings } from "../settings/file.ts";
import { lastModelFile, listedPick, readLastModel, withLastModel } from "../settings/last-model.ts";
import { appendEvent, eventsOfTypes } from "../store/events.ts";
import { toApiTools } from "../tools/registry.ts";
import type { EventData, ModelInfo, StoredEvent } from "../types.ts";
import { checkFolder } from "../workspace/folder.ts";
import { continueBudget, estimateTokens, type RecordFacts, transcript } from "./transcript.ts";

type Continues = NonNullable<EventData["thread.created"]["continues"]>;

// Strict, as the import routes' bodies are: a field desk doesn't act on is
// refused rather than ignored. workspace: the record's folder, when the
// owner ticks "Work in <folder>"; absent, the default folder.
const continueBody = z.strictObject({
  how: z.enum(["whole", "recent"]),
  model: z.string().min(1).max(200).optional(),
  provider: z.string().min(1).max(50).optional(),
  text: z.string().min(1),
  clientId: z.string().min(1).max(200),
  workspace: z.string().min(1).optional(),
});

const estimateQuery = z.object({
  model: z.string().min(1).max(200).optional(),
  provider: z.string().min(1).max(50).optional(),
});

type FoundRecord = { facts: RecordFacts; messages: StoredEvent[] };

// A finished record that isn't hidden, with its messages, or why it can't be continued.
function readRecord(deps: HttpDeps, thread: string): FoundRecord | Response {
  type Row = { title: string; imported: string; complete: number | null; hidden: number | null };
  const sql = `SELECT t.title, json_extract(e.raw, '$.data.imported') AS imported,
      (SELECT 1 FROM events c WHERE c.type = 'import.complete' AND c.thread = t.id LIMIT 1) AS complete,
      (SELECT json_extract(h.raw, '$.data.hidden') FROM events h WHERE h.type = 'import.hidden' AND h.thread = t.id ORDER BY h.cursor DESC LIMIT 1) AS hidden
    FROM threads t JOIN events e ON e.type = 'thread.created' AND e.thread = t.id WHERE t.id = ? AND t.kind = 'imported'`;
  const row = deps.db.query<Row, [string]>(sql).get(thread);
  if (!row || row.complete === null) return new Response("No such imported chat", { status: 404 });
  if (row.hidden === 1) return new Response("This chat's import was undone. Restore it to continue it.", { status: 409 });
  const messages = eventsOfTypes(deps.db, ["import.message"], thread);
  if (messages.length === 0) return new Response("This imported chat has no messages to continue.", { status: 409 });
  const { source, cwd } = JSON.parse(row.imported) as NonNullable<EventData["thread.created"]["imported"]>;
  return { facts: { title: row.title, source, cwd }, messages };
}

type ModelPick = { start: Start; info: ModelInfo | undefined; listed: ModelInfo[] | undefined; defaults: Defaults };

// The model and provider as a new chat chooses them: the owner's pick, else
// the defaults. The list is always read, since only it knows the window.
async function pickModel(deps: HttpDeps, wanted: { model?: string; provider?: string }): Promise<ModelPick | Response> {
  const listed = await listModelsQuickly(deps.models);
  const lastFile = lastModelFile(settingsFile(deps));
  const defaults = withLastModel(newThreadDefaults(deps), listedPick(readLastModel(lastFile), listed));
  const start = chooseStart(listed, wanted, defaults);
  if ("problem" in start) return badRequest(start.problem);
  const info = listed?.find((each) => each.id === start.model && providerOf(each) === (start.provider ?? ANTHROPIC));
  return { start, info, listed, defaults };
}

// desk's usual system prompt and tools for a new chat, composed as the New
// thread route composes them, and pinned for the chat's life.
function chatCreated(deps: HttpDeps, pick: ModelPick, workspace: string, title: string, continues: Continues): EventData["thread.created"] {
  const { start, info, listed, defaults } = pick;
  const settings = readSettings(settingsFile(deps)).settings;
  const facts = { ...modelFacts(start.provider ?? ANTHROPIC, start.model, listed, settings), workspace };
  const isYoloOn = isYoloOffered(deps.yoloSetting ?? (() => YOLO_DEFAULTS));
  const dataDir = dirname(settingsFile(deps));
  const composed = composeSystem(builtinSections, { facts, settings, workspace, options: {}, ownerSystem: defaults.system, isYoloOn, dataDir });
  const forChat = newThreadTools(deps);
  const data: EventData["thread.created"] = {
    ...forChat.pinned,
    title,
    model: start.model,
    effort: effortFor(defaults, start.model, info?.efforts),
    system: composed.system,
    workspace,
    tools: toApiTools(forChat.tools),
    ...composed.pinned,
    continues,
  };
  if (start.provider) data.provider = start.provider;
  return data;
}

// Writes the new chat, its transcript note and the owner's message in one
// transaction, then starts its reply. A retry with the same clientId finds
// the chat the first made, checked inside the transaction so two can't both write.
function startChat(deps: HttpDeps, record: string, created: EventData["thread.created"], note: string, user: EventData["msg.user"]): Response {
  const earlierSql = `SELECT c.thread FROM events e JOIN client_ids c ON c.thread = e.thread AND c.client_id = ?
    WHERE e.type = 'thread.created' AND json_extract(e.raw, '$.data.continues.record') = ?`;
  const thread = Bun.randomUUIDv7();
  const store = deps.db.transaction((): { id: string; events: StoredEvent[] } => {
    const earlier = deps.db.query<{ thread: string }, [string, string]>(earlierSql).get(user.clientId, record);
    if (earlier) return { id: earlier.thread, events: [] };
    const events = [
      appendEvent(deps.db, deps.node, deps.clock, { thread, type: "thread.created", data: created }),
      appendEvent(deps.db, deps.node, deps.clock, { thread, type: "msg.system", data: { text: note } }),
      appendEvent(deps.db, deps.node, deps.clock, { thread, type: "msg.user", data: user }),
    ];
    deps.db.query("INSERT INTO client_ids (thread, client_id, event_id) VALUES (?, ?, ?)").run(thread, user.clientId, events[2]!.id);
    return { id: thread, events };
  });
  const { id, events } = store.immediate();
  if (events.length === 0) return Response.json({ id });
  for (const event of events) deps.bus.publish({ type: "event", event });
  deps.replies.start(thread);
  // Warms the shadow repo, as a new chat does, so the first checkpoint is quick.
  deps.checkpoints.snapshot(created.workspace!).catch((err) => console.error(`desk: no first snapshot of ${created.workspace}`, err));
  return Response.json({ id });
}

export async function postContinue(deps: HttpDeps, record: string, req: Request): Promise<Response> {
  const body = await readBody(req, continueBody);
  if (typeof body === "string") return badRequest(body);
  const found = readRecord(deps, record);
  if (found instanceof Response) return found;
  const checked = checkFolder(body.workspace ?? newThreadDefaults(deps).workspace);
  if ("problem" in checked) return badRequest(checked.problem);
  const pick = await pickModel(deps, body);
  if (pick instanceof Response) return pick;

  const budget = continueBudget(pick.info?.contextWindow);
  const isWhole = body.how === "whole";
  const carried = transcript(found.facts, found.messages, isWhole ? {} : { budget });
  const tokens = estimateTokens(carried.text);
  if (isWhole && tokens > budget) {
    return new Response(`This chat is too long to carry whole: about ${tokens.toLocaleString("en-US")} tokens, over this model's ${budget.toLocaleString("en-US")}. Continue with the recent part, or summarize it first.`, { status: 409 });
  }
  const continues: Continues = { record, through: carried.through, how: body.how };
  const created = chatCreated(deps, pick, checked.folder, found.facts.title, continues);
  return startChat(deps, record, created, carried.text, { text: body.text, clientId: body.clientId });
}

// What the record view shows before the owner types: whether the record
// goes whole on this model, and how large it is.
export async function getContinueEstimate(deps: HttpDeps, record: string, req: Request): Promise<Response> {
  const query = estimateQuery.safeParse(Object.fromEntries(new URL(req.url).searchParams));
  if (!query.success) return badRequest(z.prettifyError(query.error));
  const found = readRecord(deps, record);
  if (found instanceof Response) return found;
  const pick = await pickModel(deps, query.data);
  if (pick instanceof Response) return pick;
  const budget = continueBudget(pick.info?.contextWindow);
  const tokens = estimateTokens(transcript(found.facts, found.messages).text);
  return Response.json({ model: pick.start.model, provider: pick.start.provider ?? ANTHROPIC, tokens, budget, fits: tokens <= budget });
}
