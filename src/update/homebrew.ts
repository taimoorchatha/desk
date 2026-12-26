// Homebrew owns a binary installed through its tap: replacing it from here
// would write inside the Cellar while `brew` still believes the old version
// is installed, so desk leaves such an install to `brew upgrade desk`.
import { realpathSync } from "node:fs";

export const BREW_ADVICE = "installed with Homebrew, run `brew upgrade desk`";

// The Cellar holds the real file; /opt/homebrew/bin/desk (or /usr/local/bin/desk)
// is a symlink into it, so the path is resolved first.
export function isHomebrewInstall(execPath: string): boolean {
  let realPath = execPath;
  try {
    realPath = realpathSync(execPath);
  } catch {
    // A path that can't be resolved is judged as given.
  }
  return realPath.includes("/Cellar/desk/");
}
