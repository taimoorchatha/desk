// Guards a crash that tests rendering to a string can't see: an effect written as
// `useEffect(() => expr)` returns expr's value as its cleanup, and browsers now
// return Promises from calls like scrollIntoView, so React throws on cleanup and
// unmounts the whole app.
import { expect, test } from "bun:test";
import { Glob } from "bun";

test("no effect returns the value of a bare expression", async () => {
  const offenders: string[] = [];
  for await (const path of new Glob("src/web/**/*.tsx").scan(".")) {
    const source = await Bun.file(path).text();
    source.split("\n").forEach((line, i) => {
      if (/use(Layout)?Effect\(\(\) => [^{]/.test(line)) offenders.push(`${path}:${i + 1}`);
    });
  }
  expect(offenders).toEqual([]);
});
