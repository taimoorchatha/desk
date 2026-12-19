// A model starts a chat under its own (docs/spec/child-chats.md, decision 3):
// the refusals, the one ask for a folder outside this chat's, then the new
// chat's thread.created and its task in one transaction, and the start.
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { isYoloOffered } from "../awareness/notes.ts";
import { chatSystem, modelFacts } from "../awareness/prompt.ts";
import type { Bus } from "../bus.ts";
import { config } from "../config.ts";
import { listModelsQuickly } from "../http/thread-provider.ts";
import { ANTHROPIC, providerOf } from "../llm/providers.ts";
import { cleanTitle } from "../peers/seam.ts";
import type { Limits } from "../permissions/limits.ts";
import { loadYoloSetting } from "../permissions/rules.ts";
import { effectiveDefaults, effortFor, readSettings } from "../settings/file.ts";
import { childId } from "../store/lineage.ts";
import { isInside } from "../tools/paths.ts";
import type { AppendInput, EventData, Llm, ModelInfo, StartChatInput, StoredEvent, ToolCtx } from "../types.ts";
import { checkFolder } from "../workspace/folder.ts";

// viewOf is the reply loop's thread cache: a branch's history includes its chat's.
export type ChildrenDeps = {
  db: Database;
  bus: Bus;
  llm: Llm;
  append: (...inputs: AppendInput[]) => void;
  viewOf: (thread: string) => StoredEvent[];
  limits: () => Limits;
  replies: { start(thread: string): void; stop(thread: string): Promise<boolean>; isRunning(thread: string): boolean };
};

export type Started = { chat: string; title: string; line: string } | { refused: string };
type Created = EventData["thread.created"];

export function taskText(parent: string, task: string): string {
  const line = `[desk] Chat ${parent} started this chat and gave it the task below. Your last reply goes back to that chat as your report. The owner can read this chat and join in.`;
  return `${line}\n\n${task}`;
}

export const thousands = (tokens: number) => `${Math.round(tokens / 1000)}k`;

// What a thread runs on now. Its view holds the changes a branch inherited.
function currentOf(view: StoredEvent[]) {
  const created = view.find((event) => event.type === "thread.created")!.data as Created;
  let model = created.model;
  let effort = created.effort;
  for (const event of view) {
    if (event.type === "thread.model_changed") model = (event.data as EventData["thread.model_changed"]).model;
    if (event.type === "thread.effort_changed") effort = (event.data as EventData["thread.effort_changed"]).effort;
  }
  const execution = (view.findLast((event) => event.type === "execution.started")!.data as EventData["execution.started"]).executionId;
  return { created, model, effort, execution };
}

// A child that doesn't run where its parent was made to gets the prompt a
// new chat would get for its model, provider and folder.
function composedSystem(provider: string, model: string, folder: string, listed: ModelInfo[] | undefined): string {
  const settings = readSettings(join(config.home, "settings.json")).settings;
  const facts = { ...modelFacts(provider, model, listed, settings), workspace: folder };
  const isYoloOn = isYoloOffered(() => loadYoloSetting(join(config.home, "permissions.json")));
  return chatSystem(facts, settings, effectiveDefaults(settings, config.defaults).system, isYoloOn);
}

type Family = { depth: number; root: string };

function refusedByLimits(deps: ChildrenDeps, thread: string, row: Family): string | undefined {
  const limits = deps.limits().children;
  if (row.depth + 1 > limits.maxDepth) return `Chats nest at most ${limits.maxDepth} deep, and this chat is ${row.depth} deep, so it can't start one under it.`;
  const startedSql = "SELECT COUNT(*) AS count FROM threads WHERE parent = ? AND parent_by = 'model' AND archived = 0";
  const started = deps.db.query<{ count: number }, [string]>(startedSql).get(thread)!.count;
  if (started >= limits.maxPerChat) return `This chat has already started as many chats as it may that aren't archived: ${limits.maxPerChat} (limits.children.maxPerChat).`;
  const children = deps.db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE root = ? AND parent_by = 'model'").all(row.root);
  const live = children.filter((child) => deps.replies.isRunning(child.id)).length;
  if (live >= limits.maxLive) return `The chats models started in this family already run at the limit, ${limits.maxLive} at once (limits.children.maxLive). Wait for one to finish.`;
  return undefined;
}

export async function createChild(deps: ChildrenDeps, input: StartChatInput, ctx: ToolCtx): Promise<Started> {
  if (ctx.peer) return { refused: "Only the owner's own messages can start chats under this one." };
  if (!ctx.ask || !ctx.call) return { refused: "This chat can't start chats from here." };
  const family = deps.db.query<Family, [string]>("SELECT depth, root FROM threads WHERE id = ?").get(ctx.thread)!;
  const limited = refusedByLimits(deps, ctx.thread, family);
  if (limited) return { refused: limited };
  const checked = checkFolder(input.folder ?? ".", ctx.workspace, { forModel: true });
  if ("problem" in checked) return { refused: `${checked.problem.replace(/\.$/, "")}. No chat was started.` };
  const folder = checked.folder;

  const current = currentOf(deps.viewOf(ctx.thread));
  const provider = input.provider ?? providerOf(current.created);
  const model = input.model ?? current.model;
  const isParentsModel = provider === providerOf(current.created) && model === current.model;
  // Where the parent was made to run, the child pins the parent's prompt, so
  // its first request reads the parent's cache.
  const keepsSystem = isParentsModel && model === current.created.model && folder === current.created.workspace;
  const listed = keepsSystem ? undefined : await listModelsQuickly(() => deps.llm.listModels());
  const info = listed?.find((each) => each.id === model && providerOf(each) === provider);
  if (!isParentsModel && !listed) return { refused: "The model list didn't answer; try again." };
  if (!isParentsModel && !info) return { refused: `${provider} doesn't list ${model}.` };
  // Background use of a ChatGPT plan needs the owner's switch; a chat a model
  // starts runs without the owner's message. The cause only words the refusal.
  if (deps.llm.backgroundRefusal?.(provider, "peer")) {
    return { refused: `A model can't start a chat on ${provider} while "Let ChatGPT chats run in the background" is off in Settings.` };
  }

  const title = cleanTitle(input.title ?? input.task.trim().split("\n")[0]!) || "Chat under another";
  if (!isInside(ctx.workspace, folder)) {
    const reason = `The model wants to start a chat that works in ${folder}, outside this chat's folder ${ctx.workspace}.`;
    const summary = `start chat "${title}" on ${model}, in ${folder}\n\n${input.task}`;
    const allowed = await ctx.ask({ tool: "start_chat", reason, summary, once: true });
    if (!allowed) return { refused: `No chat was started in ${folder}: the owner didn't allow it (denied, stopped, or desk restarted while asking).` };
  }

  const chat = childId(ctx.thread, current.execution, ctx.call);
  const cap = deps.limits().children.budgetTokens;
  const budget = Math.min(cap, input.budgetTokens ?? cap);
  const line = `Started chat "${title}" (id ${chat}) under this one, in ${folder}, on ${model} (${provider}), budget ${thousands(budget)} tokens. It works on its own. Read its reply with read_chat.`;
  // A retried call finds the chat its first try made.
  const exists = deps.db.query("SELECT 1 FROM threads WHERE id = ?").get(chat) !== null;
  if (exists) return { chat, title, line };

  const effort = effortFor({ effort: input.effort ?? current.effort, efforts: {} }, model, info?.efforts);
  const parent = { thread: ctx.thread, by: "model" as const, call: ctx.call, execution: current.execution, depth: family.depth + 1, budget };
  const system = keepsSystem ? current.created.system : composedSystem(provider, model, folder, listed);
  const created: Created = { title, model, effort, system, workspace: folder, tools: current.created.tools, parent };
  if (provider !== ANTHROPIC) created.provider = provider;
  const task: EventData["msg.user"] = { text: taskText(ctx.thread, input.task), clientId: `task-${ctx.call}`, from: { parent: { thread: ctx.thread, call: ctx.call } } };
  deps.append({ thread: chat, type: "thread.created", data: created }, { thread: chat, type: "msg.user", data: task });
  deps.replies.start(chat);
  return { chat, title, line };
}
