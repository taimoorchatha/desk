// GET /api/update: the newer release the daily check knows of, for the status
// bar (docs/spec/update.md). Asking GitHub happens here, at most once a day.
import { dirname, join } from "node:path";
import packageJson from "../../package.json";
import { isCompiled } from "../cli/doctor.ts";
import { readSettings } from "../settings/file.ts";
import { createUpdateCheck } from "../update/check.ts";
import { isHomebrewInstall } from "../update/homebrew.ts";
import { GITHUB_API, type Gh, newestRelease, releaseServer } from "../update/release.ts";
import { type HttpDeps, withSecurityHeaders } from "./routes.ts";
import { settingsFile } from "./settings.ts";

type Server = { upgrade?: unknown };

// gh runs synchronously, so inside a request it would hold every tab, stream
// and approval until it returned, with no timeout. While the repo is private
// (GitHub's API answers 404) the daily check knows of no update; the
// terminal's `desk update --check` still asks through gh.
const noGh: Gh = () => ({ code: 1, stdout: "", stderr: "the daily check doesn't run gh" });

// Kept beside settings.json, in desk's own data folder.
export function updateCheckFile(deps: HttpDeps): string {
  return join(dirname(settingsFile(deps)), "update-check.json");
}

export function createUpdateRoutes(deps: HttpDeps) {
  // A settings.json that doesn't parse or fails the schema reads as {}, which
  // would turn an owner's "off" back on, so a broken file counts as off.
  const checkIsOn = () => {
    const { settings, problem } = readSettings(settingsFile(deps));
    return problem === undefined && settings.updates?.check !== false;
  };
  // A checkout updates with git pull, so only an installed binary asks GitHub;
  // in dev mode the fake release server can stand in for it.
  const asksForReleases = isCompiled(import.meta.dir) || releaseServer(process.env).api !== GITHUB_API;
  const available = createUpdateCheck({
    file: () => updateCheckFile(deps),
    current: packageJson.version,
    enabled: () => asksForReleases && checkIsOn(),
    newest: async () => (await newestRelease(process.env, noGh)).version,
    now: Date.now,
  });

  const homebrew = isHomebrewInstall(process.execPath);

  async function getUpdate(): Promise<Response> {
    return Response.json({ available: await available(), check: checkIsOn(), homebrew });
  }

  return {
    "/api/update": { GET: async (req: Request, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await getUpdate())) },
  };
}
