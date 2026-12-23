// The owner's routes for skills in Settings (#120, docs/spec/m5a.md BF): the
// skills desk finds in the owner's home folder and in a folder, "Trust this
// workspace", one skill's text to review, and approving that exact text.
// Only these guarded routes write a skill's trust to trust.json, so no tool,
// command or model can trust a folder or approve a skill.
import { dirname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { userHome } from "../config.ts";
import { trustFilePath } from "../instructions/section.ts";
import { isInsideSkillsFolder, MAX_SKILL_BYTES, scanSkills, type SkippedSkill } from "../skills/scan.ts";
import { folderFiles } from "../skills/tool.ts";
import { isInside, readCheckedFile, realish } from "../tools/paths.ts";
import { approvedFiles, approveFile, isFolderTrusted, readTrust, setFolderTrusted } from "../trust/file.ts";
import type { SkillRef } from "../types.ts";
import { checkFolder } from "../workspace/folder.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { settingsFile } from "./settings.ts";

type Server = { upgrade?: unknown };

// "home": trusted as the owner's; the rest are a folder's skill against its approval.
type SkillState = "home" | "approved" | "changed" | "not approved";
export type SkillRow = { name: string; description: string; path: string; hash: string; modelInvocable: boolean; state: SkillState };

const trustBody = z.object({ workspace: z.string().min(1), trusted: z.boolean() });
const approveBody = z.object({ workspace: z.string().min(1), name: z.string().min(1).max(64), hash: z.string().regex(/^[0-9a-f]{64}$/) });

// trust.json keys a skill by its SKILL.md's path from the folder, as instruction files are.
function approvalKey(folder: string, skill: SkillRef): string {
  return relative(folder, join(skill.path, "SKILL.md"));
}

export function createSkillsRoutes(deps: HttpDeps) {
  const trustFile = () => trustFilePath(dirname(settingsFile(deps)));

  // The folder's own skills, as a new chat there would find them now.
  function folderSkills(folder: string): { skills: SkillRef[]; skipped: SkippedSkill[] } {
    const { skills, skipped } = scanSkills(userHome(), folder);
    return { skills: skills.filter((skill) => skill.source === "workspace"), skipped: skipped.filter((each) => isInside(folder, each.path)) };
  }

  function row(skill: SkillRef, state: SkillState): SkillRow {
    const { name, description, path, hash, modelInvocable } = skill;
    return { name, description, path, hash, modelInvocable, state };
  }

  // The owner's skills, and the folders trust.json trusts. A broken trust.json trusts nothing, and says why.
  function getSkills(): Response {
    const home = userHome();
    const { skills, skipped } = scanSkills(home, home);
    const { trust, problem } = readTrust(trustFile());
    const trusted = trust.folders.filter((entry) => entry.trusted === true).map((entry) => entry.folder);
    return Response.json({ home: skills.map((skill) => row(skill, "home")), homeSkipped: skipped, trusted, problem: problem ?? null });
  }

  function getFolder(req: Request): Response {
    const checked = checkFolder(new URL(req.url).searchParams.get("workspace") ?? "");
    if ("problem" in checked) return badRequest(checked.problem);
    const folder = checked.folder;
    const { skills, skipped } = folderSkills(folder);
    const approved = approvedFiles(trustFile(), folder);
    const stateOf = (skill: SkillRef): SkillState => {
      const pinned = approved.get(approvalKey(folder, skill));
      if (pinned === skill.hash) return "approved";
      return pinned === undefined ? "not approved" : "changed";
    };
    const rows = skills.map((skill) => row(skill, stateOf(skill)));
    return Response.json({ folder, trusted: isFolderTrusted(trustFile(), folder), skills: rows, skipped });
  }

  // Only a skill the scan finds now, so this never reads an arbitrary path.
  function getText(req: Request): Response {
    const params = new URL(req.url).searchParams;
    const checked = checkFolder(params.get("workspace") ?? "");
    if ("problem" in checked) return badRequest(checked.problem);
    const skill = folderSkills(checked.folder).skills.find((each) => each.name === params.get("name"));
    if (!skill) return new Response("No such skill in this folder", { status: 404 });
    let bytes: Buffer | undefined;
    try {
      bytes = readCheckedFile(realish(join(skill.path, "SKILL.md")), MAX_SKILL_BYTES);
    } catch {
      bytes = undefined;
    }
    if (!bytes) return new Response(`${skill.name}'s SKILL.md can't be read any more`, { status: 409 });
    return Response.json({ name: skill.name, hash: skill.hash, text: bytes.toString("utf8"), files: folderFiles(skill.path) });
  }

  async function putTrust(req: Request): Promise<Response> {
    const body = await readBody(req, trustBody);
    if (typeof body === "string") return badRequest(body);
    let folder = body.workspace;
    if (body.trusted) {
      const checked = checkFolder(body.workspace);
      if ("problem" in checked) return badRequest(checked.problem);
      folder = checked.folder;
    } else {
      // A folder that has gone away can still be untrusted, but one that is now
      // a link isn't followed: that would untrust another folder instead.
      if (!isAbsolute(folder) || realish(folder) !== folder) return new Response(`${folder} isn't a folder's real path; desk won't follow it.`, { status: 409 });
    }
    try {
      setFolderTrusted(trustFile(), folder, body.trusted);
    } catch (err) {
      return new Response(err instanceof Error ? err.message : String(err), { status: 409 });
    }
    return Response.json({ folder, trusted: body.trusted });
  }

  // The hash is what the owner reviewed: a skill changed since is refused, so
  // the owner never approves text they didn't see.
  async function postApprove(req: Request): Promise<Response> {
    const body = await readBody(req, approveBody);
    if (typeof body === "string") return badRequest(body);
    const checked = checkFolder(body.workspace);
    if ("problem" in checked) return badRequest(checked.problem);
    const folder = checked.folder;
    if (!isFolderTrusted(trustFile(), folder)) return new Response(`Trust ${folder} first: an approved skill counts only in a trusted folder`, { status: 409 });
    const skill = folderSkills(folder).skills.find((each) => each.name === body.name);
    if (!skill) return new Response("No such skill in this folder", { status: 404 });
    if (skill.hash !== body.hash) return new Response(`${skill.name} changed since you reviewed it; review it again`, { status: 409 });
    if (!isInsideSkillsFolder(folder, skill.path)) {
      const reason = `${skill.name} links to ${skill.path}, outside .claude/skills and .agents/skills, where desk can't keep chats from changing the files beside its SKILL.md. Move it into the skills folder to approve it.`;
      return new Response(reason, { status: 409 });
    }
    try {
      approveFile(trustFile(), folder, approvalKey(folder, skill), skill.hash);
    } catch (err) {
      return new Response(err instanceof Error ? err.message : String(err), { status: 409 });
    }
    return Response.json({ ok: true });
  }

  function guarded(handler: (req: Request) => Response | Promise<Response>) {
    return async (req: Request, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/skills": { GET: guarded(getSkills) },
    "/api/skills/folder": { GET: guarded(getFolder) },
    "/api/skills/text": { GET: guarded(getText) },
    "/api/skills/trust": { PUT: guarded(putTrust) },
    "/api/skills/approve": { POST: guarded(postApprove) },
  };
}
