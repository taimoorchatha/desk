// The walk bench's tree: small text files, 100 to a folder, three levels deep,
// one in 50 holding "needle". The same count always makes the same tree.
//   bun bench/isolation/tree.ts <folder> [files=50000]
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function makeTree(root: string, files = 50_000): void {
  const done = join(root, `.complete-${files}`);
  if (existsSync(done)) return;
  for (let n = 0; n < files; n++) {
    const folder = Math.floor(n / 100);
    const dir = join(root, `a${folder % 10}`, `b${Math.floor(folder / 10) % 10}`, `c${Math.floor(folder / 100)}`);
    if (n % 100 === 0) mkdirSync(dir, { recursive: true });
    const line = n % 50 === 0 ? "a needle here\n" : "nothing\n";
    writeFileSync(join(dir, `f${n % 100}.txt`), `line one of file ${n}\n${line}`.repeat(20));
  }
  writeFileSync(done, "");
}

if (import.meta.main) {
  const [root, files = "50000"] = process.argv.slice(2);
  if (!root) throw new Error("usage: bun bench/isolation/tree.ts <folder> [files]");
  makeTree(root, Number(files));
  console.log(`${root}: ${files} files`);
}
