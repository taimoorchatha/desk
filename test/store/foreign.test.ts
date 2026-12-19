import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foreignRows } from "../../src/store/foreign.ts";

const scratch = mkdtempSync(join(tmpdir(), "desk-foreign-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("rows are read one by one and the file cannot be written", () => {
  const path = join(scratch, "other.sqlite");
  const db = new Database(path);
  db.run("CREATE TABLE t (a TEXT)");
  db.run("INSERT INTO t VALUES ('x'), ('y')");
  db.close();

  expect([...foreignRows(path, "SELECT a FROM t")]).toEqual([{ a: "x" }, { a: "y" }]);
  expect(() => [...foreignRows(path, "DELETE FROM t")]).toThrow();
  expect([...foreignRows(path, "SELECT count(*) AS n FROM t")]).toEqual([{ n: 2 }]);
});
