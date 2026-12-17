// Files that something outside the sandbox runs later (docs/spec/yolo.md,
// "What runs after YOLO"). desk can't tell a good edit to them from a bad one,
// so it names them first when it lists what changed. A later package may add names.
export const RUNS_CODE_FILES = [
  ".pre-commit-config.yaml", "lefthook.yml", ".envrc", "Makefile", "justfile", "pyproject.toml", "setup.py",
  "package.json", "package-lock.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml",
  ".gitlab-ci.yml", "Jenkinsfile", ".vscode/tasks.json", ".vscode/settings.json",
];
export const RUNS_CODE_FOLDERS = [".husky/", ".github/workflows/", ".circleci/"];

export function runsCode(file: string): boolean {
  const isNamed = RUNS_CODE_FILES.some((name) => file === name || file.endsWith(`/${name}`));
  const isInFolder = RUNS_CODE_FOLDERS.some((folder) => file.startsWith(folder) || file.includes(`/${folder}`));
  return isNamed || isInFolder || file.endsWith(".sh");
}

export function runsCodeFirst(files: string[]): string[] {
  return [...files.filter(runsCode), ...files.filter((file) => !runsCode(file))];
}
