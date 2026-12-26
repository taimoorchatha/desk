// The files desk hides from the model because they usually hold secrets:
// keys, tokens and passwords (docs/security/audit.md B-16). This one list is
// what both sandboxes deny, and what read_file, list_files, search, downloads,
// the browser's file pages and the prompt files a chat can link to refuse.
//
// The owner's readEnvFiles switch for a workspace (Settings → ".env files")
// lifts the whole list for that workspace: a project whose tests read a
// fixture key needs a way back, and one switch is easier to reason about
// than two. Only the owner's guarded route
// or a hand edit of permissions.json sets it; nothing a model, chat or tool
// does can. Outside the workspace the list holds, but for the thread's own
// temp folder and the folders the owner opened on purpose, where seatbelt.ts
// lifts it on macOS.
//
// How a name reads:
//   ".netrc"            a file with this name, in any folder
//   "*.pem"             * stands for any characters within one name
//   ".aws/credentials"  a file whose path ends with these names
//   ".ssh/"             a folder: every file inside it, at any depth
// An exception (`unless`) reads the same way: "ssl_certs/" spares every
// file below a folder of that name.
// Letter case is ignored. Only a file's bytes are hidden: its name still shows
// to stat, so ls and git status work, and a folder that matches a file's name
// (a Python virtualenv named .env) stays readable.
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

type SecretName = { name: string; unless?: string[]; why: string };

// Committed .env templates hold no values.
export const ENV_TEMPLATES = [".env.example", ".env.sample", ".env.template"];

export const SECRET_FILES: SecretName[] = [
  { name: ".env*", unless: ENV_TEMPLATES, why: "an app's settings, usually its API keys and passwords" },
  { name: ".ssh/", why: "SSH private keys, and the config and known_hosts that map the hosts you reach" },
  // ssh-keygen's names, with anything after (id_ed25519_work). Not id_* as a
  // whole, which would hide id_test.go. The .pub halves are public.
  { name: "id_rsa*", unless: ["*.pub"], why: "an SSH private key kept outside ~/.ssh" },
  { name: "id_dsa*", unless: ["*.pub"], why: "an SSH private key kept outside ~/.ssh" },
  { name: "id_ecdsa*", unless: ["*.pub"], why: "an SSH private key kept outside ~/.ssh" },
  { name: "id_ed25519*", unless: ["*.pub"], why: "an SSH private key kept outside ~/.ssh" },
  { name: "id_xmss*", unless: ["*.pub"], why: "an SSH private key kept outside ~/.ssh" },
  // Certificates are public, and a command can't connect anywhere without
  // its CA bundle: macOS's /etc/ssl/cert.pem, Homebrew's, certifi's
  // cacert.pem in every Python virtualenv (pip's own included), Fedora's
  // tls-ca-bundle.pem, a company's corp-ca.pem, Docker's ca.pem and cert.pem,
  // Let's Encrypt's chain.pem and fullchain.pem; grpcio's roots.pem, which
  // Google Cloud's Python clients load for TLS; RubyGems' and Bundler's
  // pinned CAs in ssl_certs/, loaded on every HTTPS connection. Their keys
  // (key.pem, privkey.pem, ca-key.pem) stay hidden.
  {
    name: "*.pem",
    unless: ["cert.pem", "cacert.pem", "*ca.pem", "*ca-bundle*.pem", "*ca-certificates*.pem", "chain.pem", "fullchain.pem", "roots.pem", "ssl_certs/"],
    why: "TLS and SSH private keys",
  },
  { name: "*.key", why: "a private key" },
  { name: "*.p12", why: "a certificate with its private key" },
  { name: "*.pfx", why: "a certificate with its private key" },
  { name: ".netrc", why: "logins for curl, git and ftp" },
  // Not .npmrc: npm quietly ignores a project .npmrc it can't read, so installs
  // would use the wrong registry with no warning, and the tokens usually sit
  // in ~/.npmrc, in the home folder commands can't read.
  { name: ".pypirc", why: "PyPI upload tokens" },
  { name: ".git-credentials", why: "git's stored passwords and tokens" },
  { name: ".aws/credentials", why: "AWS access keys" },
  { name: ".aws/config", why: "AWS profiles, which can hold keys" },
  { name: ".config/gcloud/", why: "Google Cloud tokens" },
  { name: ".azure/", why: "Azure CLI tokens" },
  { name: ".kube/config", why: "Kubernetes cluster keys and tokens" },
  { name: ".docker/config.json", why: "container registry logins" },
  { name: ".gnupg/", why: "GPG private keys" },
];

// A name as a regex source that both JavaScript and macOS's sandbox read. It
// has no letter escapes, because seatbelt.ts turns each letter into a class
// of both cases. A file's pattern ends at the end of the path; a folder's
// ends in a slash, so it matches every path below the folder.
function patternOf(name: string): string {
  const isFolder = name.endsWith("/");
  const body = name.replace(/\/$/, "").replaceAll(".", "\\.").replaceAll("*", "[^/]*");
  return isFolder ? `/${body}/` : `/${body}$`;
}

// For seatbelt.ts: a path is secret when it matches an entry's pattern and
// none of its exceptions.
export const SECRET_PATTERNS = SECRET_FILES.map((entry) => ({ name: entry.name, match: patternOf(entry.name), unless: (entry.unless ?? []).map(patternOf) }));

// For seatbelt.ts: the folders on the way to a path on the list, such as .aws
// for .aws/credentials. macOS's rules match a path, so renaming one of these
// would carry the files inside out from under their rule.
export const SECRET_PARENT_PATTERNS = [
  ...new Set(
    SECRET_FILES.flatMap((entry) => {
      const names = entry.name.replace(/\/$/, "").split("/");
      const folderCount = entry.name.endsWith("/") ? names.length : names.length - 1;
      const folders = names.slice(0, folderCount).map((_, index) => names.slice(0, index + 1).join("/"));
      return folders.map((folder) => `/${folder.replaceAll(".", "\\.")}$`);
    }),
  ),
];

// JavaScript tests a file's own name with a regex, and the rest of the path
// with plain string tests: a walk asks about every file it lists, and one
// regex over whole paths made a 50k-file walk take twice as long.
function nameRegex(glob: string): RegExp {
  return new RegExp(`^${glob.replaceAll(".", "\\.").replaceAll("*", "[^/]*")}$`);
}

const matchers = SECRET_FILES.map((entry) => {
  const exceptions = entry.unless ?? [];
  const unless = {
    names: exceptions.filter((name) => !name.endsWith("/")).map(nameRegex),
    folders: exceptions.filter((name) => name.endsWith("/")).map((name) => `/${name}`),
  };
  if (entry.name.endsWith("/")) return { folder: `/${entry.name}`, unless };
  if (entry.name.includes("/")) return { pathEnd: `/${entry.name}`, unless };
  return { name: nameRegex(entry.name), unless };
});
const folders = SECRET_FILES.filter((entry) => entry.name.endsWith("/")).map((entry) => `/${entry.name}`);
// One regex for every name, so a file that matches nothing, nearly every
// file, costs one test of its name and a few of its path.
const anyName = new RegExp(matchers.flatMap((matcher) => (matcher.name ? [`(?:${matcher.name.source})`] : [])).join("|"));

// macOS volumes fold letters as Unicode does: `.\u017Fsh` (a long s) opens
// `.ssh`. Folded on every system: hiding a file with such a name on Linux
// costs nothing. Plain ASCII needs only lowercasing. The leading slash lets a
// relative path's first name match.
function folded(path: string): string {
  const isAscii = !/[^\x00-\x7f]/.test(path);
  if (isAscii) return `/${path.toLowerCase()}`;
  return `/${path.normalize("NFD").toLowerCase().toUpperCase().toLowerCase()}`;
}

// Whether the file at `path` is secret: its name is on the list, or it sits
// inside a folder that is. Absolute or relative paths, and a bare name.
export function isSecretFile(path: string): boolean {
  const text = folded(path);
  const name = text.slice(text.lastIndexOf("/") + 1);
  const anyNameMatches = anyName.test(name);
  return matchers.some((matcher) => {
    if (matcher.name && !anyNameMatches) return false;
    let matches = false;
    if (matcher.name) matches = matcher.name.test(name);
    else if (matcher.pathEnd) matches = text.endsWith(matcher.pathEnd);
    else matches = text.includes(matcher.folder!);
    if (!matches) return false;
    const isException = matcher.unless.names.some((rule) => rule.test(name)) || matcher.unless.folders.some((folder) => text.includes(folder));
    return !isException;
  });
}

// Whether every file in the folder at `path` is secret, so it can be refused
// or skipped whole.
export function isSecretFolder(path: string): boolean {
  const text = `${folded(path)}/`;
  return folders.some((folder) => text.includes(folder));
}

// For rg, which can't read regexes for paths: one exclude per entry, in
// gitignore's terms. A name alone matches at any depth; one with a slash is
// anchored, so it gets **/ in front. Exceptions can't be said this way, so
// search also skips the templates and .pub keys; read_file still reads them.
export const SECRET_RG_EXCLUDES = SECRET_FILES.map((entry) => {
  const name = entry.name.replace(/\/$/, "");
  return name.includes("/") ? `--iglob=!**/${name}` : `--iglob=!${name}`;
});

// The secret files and folders at the top of `folder`, and those on the list
// by a path from it, such as .aws/credentials: all that bwrap, which can't
// match names, can hide, and what a check's copy of a checkpoint leaves out.
// Only what exists now. A folder that is a link, or a path reached through
// one, is left out: bwrap can't mount through a link (#100), and hiding a
// link to / would hide everything. Those, like any secret file deeper down,
// are SECURITY.md's L-1.
// Called before every Linux command and every check, while a build may be
// making and removing files here: names are tested first, so only the few
// matches are looked at on disk, and one that vanished is simply left out.
export function secretsAtTop(folder: string): { files: string[]; folders: string[] } {
  const files: string[] = [];
  const folders: string[] = [];
  if (!isRealFolder(folder)) return { files, folders };
  const topLevel = readdirSync(folder).filter((name) => isSecretFile(name) || isSecretFolder(name));
  const byPath = SECRET_FILES.filter((entry) => entry.name.includes("/")).map((entry) => entry.name.replace(/\/$/, ""));
  const named = [...new Set([...topLevel, ...byPath])].map((name) => join(folder, name));
  for (const path of named) {
    const isUnderRealFolder = dirname(path) === folder || isRealFolder(dirname(path));
    if (!isUnderRealFolder) continue;
    if (isSecretFolder(path)) {
      if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) folders.push(path);
      continue;
    }
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) files.push(path);
  }
  return { files, folders };
}

// Whether `path` is a folder reached through no link; false once it is gone,
// or when it is a file (a .kube file where .kube/config would be).
function isRealFolder(path: string): boolean {
  try {
    return realpathSync(path) === path && lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}
