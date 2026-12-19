// Bundled by sandboxed.test.ts and run inside the browser's sandbox: prints
// the host's verdict on each path, or "allowed".
import { fileRefusal } from "../../../src/browser/host.ts";

const [workspace = "", ...paths] = process.argv.slice(2);
const check = fileRefusal(workspace, false);
console.log(JSON.stringify(paths.map((path) => check(path) ?? "allowed")));
