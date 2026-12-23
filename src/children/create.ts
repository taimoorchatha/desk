// A model starts a chat under its own (docs/spec/child-chats.md, decision 3):
// the refusals, the one ask for a folder outside this chat's, then the new
// chat's thread.created and its task in one transaction, and the start.
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { agentName } from "../agents/names.ts";
import { isYoloOffered } from "../awareness/notes.ts";
import { modelFacts } from "../awareness/prompt.ts";
import type { Bus } from "../bus.ts";
import { config } from "../config.ts";
import { chooseStart, listModelsQuickly } from "../http/thread-provider.ts";
import { ANTHROPIC, providerOf } from "../llm/providers.ts";
import { isPinnedIndexCurrent } from "../memory/section.ts";
import { cleanTitle } from "../peers/seam.ts";
import type { Limits } from "../permissions/limits.ts";
import { loadYoloSetting } from "../permissions/rules.ts";
import { profileEffort, profileModel, profileSection, shapeTools } from "../profiles/child.ts";
import { findProfiles, profileList } from "../profiles/find.ts";
import { builtinSections, composeSystem } from "../prompt/sections.ts";
import { effectiveDefaults, effortFor, readSettings } from "../settings/file.ts";
import { eventsOfTypes } from "../store/events.ts";
import { childId } from "../store/lineage.ts";
import { isInside } from "../tools/paths.ts";
import type { AppendInput, EventData, Llm, ModelInfo, StartChatInput, StoredEvent, ToolCtx } from "../types.ts";
import { checkFolder } from "../workspace/folder.ts";
import { budgetLeft, isTakenOver, thousands } from "./budget.ts";
import { carryNote } from "./carry.ts";
import { defaultWhenDone } from "./triage.ts";

// viewOf is the reply loop's thread cache: a branch's history includes its chat's.
export type ChildrenDeps = {
  db: Database;
  bus: Bus;
  llm: Llm;
  append: (...inputs: AppendInput[]) => void;
  viewOf: (thread: string) => StoredEvent[];
  limits: () => Limits;
  replies: { start(thread: string): void; stop(thread: string): Promise<boolean>; isRunning(thread: string): boolean; untilReleased(thread: string): Promise<void> };
};

export type Started = { chat: string; title: string; line: string } | { refused: string };
type Created = EventData["thread.created"];
const STOPPED = "Stopped; no chat was started.";

export function taskText(parent: string, task: string): string {
  const line = `[desk] Chat ${parent} started this chat and gave it the task below. Your last reply goes back to that chat as your report. The owner can read this chat and join in.`;
  return `${line}\n\n${task}`;
}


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
// new chat would get for its model, provider and folder, project
// instructions and saved memories included, as the New thread route composes it.
function composedSystem(db: Database, provider: string, model: string, folder: string, listed: ModelInfo[] | undefined) {
  const settings = readSettings(join(config.home, "settings.json")).settings;
  const facts = { ...modelFacts(provider, model, listed, settings), workspace: folder };
  const isYoloOn = isYoloOffered(() => loadYoloSetting(join(config.home, "permissions.json")));
  const ownerSystem = effectiveDefaults(settings, config.defaults).system;
  return composeSystem(builtinSections, { facts, settings, workspace: folder, options: {}, ownerSystem, isYoloOn, dataDir: config.home, db, provider });
}

// A chat on an agent runs on no model of desk's, so a chat it starts goes
// where a new chat from the owner would (chooseStart): the provider and model
// the call names, else the owner's defaults for new chats in settings.json,
// and a listed model when those aren't listed. Agents are left out of the
// list it picks from, since no budget can hold one.
function agentChildStart(listed: ModelInfo[] | undefined, input: StartChatInput) {
  if (!listed) return { refused: "The model list didn't answer; try again." };
  const models = listed.filter((info) => agentName(providerOf(info)) === undefined);
  const defaults = effectiveDefaults(readSettings(join(config.home, "settings.json")).settings, config.defaults);
  const start = chooseStart(models, { provider: input.provider, model: input.model }, defaults);
  if ("problem" in start) return { refused: start.problem };
  return { provider: start.provider ?? ANTHROPIC, model: start.model, effort: defaults };
}

type Family = { depth: number; root: string };

function refusedByLimits(deps: ChildrenDeps, thread: string, row: Family): string | undefined {
  const limits = deps.limits().children;
  if (row.depth + 1 > limits.maxDepth) return `Chats nest at most ${limits.maxDepth} deep, and this chat is ${row.depth} deep, so it can't start one under it.`;
  const startedSql = "SELECT COUNT(*) AS count FROM threads WHERE parent = ? AND parent_by = 'model' AND archived = 0";
  const started = deps.db.query<{ count: number }, [string]>(startedSql).get(thread)!.count;
  if (started >= limits.maxPerChat) return `This chat has already started as many chats as it may that aren't archived: ${limits.maxPerChat} (limits.children.maxPerChat).`;
  return refusedByLive(deps, row.root);
}

// A follow-up starts a chat too, so it counts against maxLive as a new one does.
function refusedByLive(deps: ChildrenDeps, root: string): string | undefined {
  const { maxLive } = deps.limits().children;
  const children = deps.db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE root = ? AND parent_by = 'model'").all(root);
  const live = children.filter((child) => deps.replies.isRunning(child.id)).length;
  if (live >= maxLive) return `The chats models started in this family already run at the limit, ${maxLive} at once (limits.children.maxLive). Wait for one to finish.`;
  return undefined;
}

// Background use of a ChatGPT plan needs the owner's switch; a chat a model
// starts runs without the owner's message. The cause only words the refusal.
function refusedInBackground(deps: ChildrenDeps, provider: string): string | undefined {
  if (!deps.llm.backgroundRefusal?.(provider, "peer")) return undefined;
  return `A model can't start a chat on ${provider} while "Let ChatGPT chats run in the background" is off in Settings.`;
}

// How `thread` stands to a chat a model started: "own" when it started it;
// "view" when the start_chat call is in its view, as a branch made after the
// call inherits it; otherwise undefined. Call ids count only within one chat
// and its branches, since another chat's model may reuse one.
export function startedFrom(deps: ChildrenDeps, thread: string, chat: string): { how: "own" | "view"; title: string } | undefined {
  const created = eventsOfTypes(deps.db, ["thread.created"], chat)[0]?.data as Created | undefined;
  const link = created?.parent;
  if (!link || link.by !== "model") return undefined;
  const title = cleanTitle(deps.db.query<{ title: string }, [string]>("SELECT title FROM threads WHERE id = ?").get(chat)!.title);
  if (link.thread === thread) return { how: "own", title };
  const chatOf = (id: string) => deps.db.query<{ chat: string }, [string]>("SELECT chat FROM threads WHERE id = ?").get(id)?.chat;
  const isCall = (event: StoredEvent) => event.type === "tool.started" && (event.data as EventData["tool.started"]).callId === link.call;
  const inView = chatOf(link.thread) === chatOf(thread) && deps.viewOf(thread).some(isCall);
  return inView ? { how: "view", title } : undefined;
}

// A next task for an idle chat this thread's model started, which the owner
// hasn't joined. It goes in as the first task did, with desk's line.
function followUp(deps: ChildrenDeps, ctx: ToolCtx, next: { chat: string; task: string; call: string }): Started {
  const { chat, call } = next;
  const from = startedFrom(deps, ctx.thread, chat);
  if (from?.how === "view") return { refused: "That chat belongs to another branch of this chat; start a new one." };
  if (!from) return { refused: `This chat didn't start chat ${chat}.` };
  if (isTakenOver(deps.db, chat)) return { refused: `The owner took over chat ${chat}; message it with send_to_chat.` };
  if (deps.replies.isRunning(chat)) return { refused: `Chat ${chat} is still working. Read its reply with read_chat {wait: true}, then give it the next task.` };
  // The watcher stops a chat only after a step, so a spent chat restarted
  // would buy one more step past its budget with each follow-up.
  const created = eventsOfTypes(deps.db, ["thread.created"], chat)[0]!.data as Created;
  if (budgetLeft(deps.db, chat) === 0) return { refused: `Chat ${chat} used its ${thousands(created.parent!.budget!)}-token budget; start a new chat for the next task.` };
  const inBackground = refusedInBackground(deps, providerOf(created));
  if (inBackground) return { refused: inBackground };
  const root = deps.db.query<Family, [string]>("SELECT depth, root FROM threads WHERE id = ?").get(ctx.thread)!.root;
  const live = refusedByLive(deps, root);
  if (live) return { refused: live };
  const task: EventData["msg.user"] = { text: taskText(ctx.thread, next.task), clientId: `task-${call}`, from: { parent: { thread: ctx.thread, call } } };
  deps.append({ thread: chat, type: "msg.user", data: task });
  deps.replies.start(chat);
  return { chat, title: from.title, line: `Gave chat "${from.title}" (id ${chat}) its next task. It works on its own. Read its reply with read_chat.` };
}

export async function createChild(deps: ChildrenDeps, input: StartChatInput, ctx: ToolCtx): Promise<Started> {
  if (ctx.peer) return { refused: "Only the owner's own messages can start chats under this one." };
  if (!ctx.ask || !ctx.call) return { refused: "This chat can't start chats from here." };
  if (input.chat && input.profile) return { refused: "A chat keeps the agent profile it started as; leave profile out to give it its next task." };
  if (input.chat) return followUp(deps, ctx, { chat: input.chat, task: input.task, call: ctx.call });
  const family = deps.db.query<Family, [string]>("SELECT depth, root FROM threads WHERE id = ?").get(ctx.thread)!;
  const limited = refusedByLimits(deps, ctx.thread, family);
  if (limited) return { refused: limited };
  // A child given 0 tokens would still run one step before the watcher stops it.
  if (budgetLeft(deps.db, ctx.thread) === 0) return { refused: "This chat has used its token budget, so it has none to give a new chat." };
  const checked = checkFolder(input.folder ?? ".", ctx.workspace, { forModel: true });
  if ("problem" in checked) {
    // checkFolder words its model refusals for change_workspace, where only the owner may make the move.
    const problem = checked.problem.replace(/, so only the owner can move this chat there, from the chat header\.$/, ", so a model can't start a chat there");
    return { refused: `${problem.replace(/\.$/, "")}. No chat was started.` };
  }
  const folder = checked.folder;

  // An agent turn records no tokens, so no budget can hold an agent child, and
  // an agent chat takes only the owner's messages (docs/spec/acp.md, decisions 4 and 8).
  const agent = agentName(input.provider);
  if (agent) return { refused: `A model can't start a chat on ${agent}: it reports no tokens, so no budget can hold it, and it takes only the owner's messages.` };
  // Read at most once: an agent chat's child needs it to be placed, and the checks below read it too.
  let listing: Promise<ModelInfo[] | undefined> | undefined;
  const listOnce = () => (listing ??= listModelsQuickly(() => deps.llm.listModels()));
  const view = deps.viewOf(ctx.thread);
  const current = currentOf(view);
  // An agent profile shapes the new chat, and can only take away (src/profiles/).
  const found = input.profile ? findProfiles(ctx.workspace) : undefined;
  const profile = found?.profiles.find((each) => each.name === input.profile);
  if (found && !profile) return { refused: `This chat can't use an agent profile named "${input.profile}", so no chat was started. ${profileList(found)}` };
  const isOnAgent = agentName(providerOf(current.created)) !== undefined;
  const parentsStart = { provider: input.provider ?? providerOf(current.created), model: input.model ?? current.model, effort: { effort: current.effort, efforts: {} } };
  const start = isOnAgent ? agentChildStart(await listOnce(), input) : parentsStart;
  if ("refused" in start) return start;
  const { provider } = start;
  // A profile's model stands in for the one the child would start on, unless the call names one.
  const profileWantsModel = !input.model && profile?.model !== undefined && profile.model !== "inherit";
  const early = profileWantsModel ? await listOnce() : undefined;
  const picked = profile && !input.model ? profileModel(profile, early, provider, start.model) : undefined;
  const model = picked?.model ?? start.model;
  const isParentsModel = provider === providerOf(current.created) && model === current.model;
  // Where the parent was made to run, the child pins the parent's prompt, so
  // its first request reads the parent's cache, unless a memory that prompt
  // lists was forgotten or edited since.
  const isParentsPlace = model === current.created.model && folder === current.created.workspace;
  const isParentsPrompt = isParentsModel && isParentsPlace && isPinnedIndexCurrent(deps.db, current.created);
  // A chat started as a profile ends with that profile's role, so a second
  // role starts from desk's prompt instead of stacking on the first.
  const stacksRoles = current.created.profile !== undefined && profile !== undefined && profile.prompt !== "";
  const keepsSystem = isParentsPrompt && !stacksRoles;
  // A carried transcript is capped by the child's model's window, so carry needs the list on the parent's model too.
  const needsList = !keepsSystem || input.carry === true;
  const listed = needsList ? await listOnce() : undefined;
  if (ctx.signal.aborted) return { refused: STOPPED };
  const info = listed?.find((each) => each.id === model && providerOf(each) === provider);
  if (!isParentsModel && !listed) return { refused: "The model list didn't answer; try again." };
  if (!isParentsModel && !info) return { refused: `${provider} doesn't list ${model}.` };
  const inBackground = refusedInBackground(deps, provider);
  if (inBackground) return { refused: inBackground };

  const title = cleanTitle(input.title ?? input.task.trim().split("\n")[0]!) || "Chat under another";
  if (!isInside(ctx.workspace, folder)) {
    const reason = `The model wants to start a chat that works in ${folder}, outside this chat's folder ${ctx.workspace}.`;
    const as = profile ? ` as agent profile "${profile.name}"` : "";
    const summary = `start chat "${title}"${as} on ${model}, in ${folder}\n\n${input.task}`;
    const allowed = await ctx.ask({ tool: "start_chat", reason, summary, once: true });
    if (!allowed) return { refused: `No chat was started in ${folder}: the owner didn't allow it (denied, stopped, or desk restarted while asking).` };
  }

  const chat = childId(ctx.thread, current.execution, ctx.call);
  const cap = deps.limits().children.budgetTokens;
  // Never more than the owner's cap, nor than a budgeted parent has left.
  const budget = Math.min(cap, input.budgetTokens ?? cap, budgetLeft(deps.db, ctx.thread) ?? cap);
  const fromProfile = profile ? profileEffort(profile) : {};
  const shaped = profile ? shapeTools(profile, current.created.tools ?? []) : undefined;
  const ignored = profile && profile.ignored.length > 0 ? `ignored ${profile.ignored.join(", ")}: desk doesn't act on them yet` : undefined;
  const notes = [picked?.note, fromProfile.note, ...(shaped?.notes ?? []), ignored].filter((note) => note !== undefined);
  const as = profile ? ` as agent profile "${profile.name}" (${profile.source})` : "";
  const leftOut = notes.length > 0 ? ` From the profile, desk ${notes.join("; ")}.` : "";
  const line = `Started chat "${title}" (id ${chat}) under this one${as}, in ${folder}, on ${model} (${provider}), budget ${thousands(budget)} tokens.${leftOut} It works on its own. Read its reply with read_chat.`;
  // A retried call finds the chat its first try made.
  const exists = deps.db.query("SELECT 1 FROM threads WHERE id = ?").get(chat) !== null;
  if (exists) return { chat, title, line };
  // The awaits above let the owner press Stop and other starts in the family
  // finish. From here to the start nothing awaits, so this check holds.
  if (ctx.signal.aborted) return { refused: STOPPED };
  const limitedNow = refusedByLimits(deps, ctx.thread, family);
  if (limitedNow) return { refused: limitedNow };

  const wantedEffort = input.effort ?? fromProfile.effort;
  const effort = effortFor(wantedEffort ? { effort: wantedEffort, efforts: {} } : start.effort, model, info?.efforts);
  const parent = { thread: ctx.thread, by: "model" as const, call: ctx.call, execution: current.execution, depth: family.depth + 1, budget };
  // Keeping the parent's prompt keeps what it pinned from instructions, memory and skills too.
  const { instructions, memory, skills, trusted } = current.created;
  const kept = { system: current.created.system, pinned: { instructions, memory, skills, trusted } };
  const composed = keepsSystem ? kept : composedSystem(deps.db, provider, model, folder, listed);
  const system = composed.system + (profile ? profileSection(profile) : "");
  const created: Created = { title, model, effort, system, workspace: folder, tools: shaped?.tools ?? current.created.tools, parent };
  if (profile) created.profile = { name: profile.name, source: profile.source, path: profile.path, hash: profile.hash, ...(notes.length > 0 ? { notes } : {}) };
  if (composed.pinned.instructions) created.instructions = composed.pinned.instructions;
  if (composed.pinned.memory) created.memory = composed.pinned.memory;
  // The skill tool reads these, so the skills the child's prompt lists can load.
  if (composed.pinned.skills) created.skills = composed.pinned.skills;
  if (composed.pinned.trusted) created.trusted = composed.pinned.trusted;
  if (provider !== ANTHROPIC) created.provider = provider;
  // The child runs the parent's tools, so it needs the pins that make its connector tools work.
  if (current.created.connectors) created.connectors = current.created.connectors;
  const task: EventData["msg.user"] = { text: taskText(ctx.thread, input.task), clientId: `task-${ctx.call}`, from: { parent: { thread: ctx.thread, call: ctx.call } } };
  const parentTitle = deps.db.query<{ title: string }, [string]>("SELECT title FROM threads WHERE id = ?").get(ctx.thread)!.title;
  const carried = input.carry ? carryNote(view, { thread: ctx.thread, title: parentTitle, call: ctx.call, contextWindow: info?.contextWindow }) : undefined;
  const note: AppendInput[] = carried ? [{ thread: chat, type: "msg.system", data: carried }] : [];
  const whenDone = defaultWhenDone(chat, readSettings(join(config.home, "settings.json")).settings);
  deps.append({ thread: chat, type: "thread.created", data: created }, ...whenDone, ...note, { thread: chat, type: "msg.user", data: task });
  deps.replies.start(chat);
  return { chat, title, line };
}
