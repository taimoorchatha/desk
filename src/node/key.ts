import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { nodeId } from "./identity.ts";

// The private key lives beside desk.db, never in it, so a copied database can
// be told apart from the original: the copy arrives without the key that
// matches the public key it records, and takes a new node id. Two machines
// writing as one id would make two different events with the same
// (origin, originSeq), which sync could never untangle.
export async function adoptMachineKey(db: Database, home: string): Promise<{ publicKey: string; newIdentity: boolean }> {
  // One write lock from reading the record to writing it: a second desk
  // starting on the same home waits on busy_timeout, then finds the record and
  // the key the first one made, instead of making a second key.
  db.run("BEGIN IMMEDIATE");
  let adopted: { publicKey: string; newIdentity: boolean; recordWritten: boolean };
  try {
    adopted = await adoptUnderLock(db, home);
  } catch (error) {
    db.run("ROLLBACK");
    throw error;
  }
  db.run("COMMIT");
  // Until a checkpoint the record sits only in desk.db-wal, which can be hours
  // on a quiet desk, and a copy of desk.db alone has to carry it.
  if (adopted.recordWritten) db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  return { publicKey: adopted.publicKey, newIdentity: adopted.newIdentity };
}

async function adoptUnderLock(db: Database, home: string) {
  db.run("CREATE TABLE IF NOT EXISTS node_key (one INTEGER PRIMARY KEY CHECK (one = 1), public_key TEXT NOT NULL)");
  // Makes sure the node row exists, so a new identity below has a row to replace.
  nodeId(db);
  const recorded = db.query<{ public_key: string }, []>("SELECT public_key FROM node_key").get()?.public_key;
  const path = join(home, "node", "key");
  const fileKey = existsSync(path) ? await readPublicKey(path) : undefined;

  if (recorded === undefined) {
    const publicKey = fileKey ?? (await makeKey(path));
    db.run("INSERT INTO node_key (one, public_key) VALUES (1, ?)", [publicKey]);
    return { publicKey, newIdentity: false, recordWritten: true };
  }
  if (recorded === fileKey) return { publicKey: recorded, newIdentity: false, recordWritten: false };

  // The key is written before the database changes, so a crash in between
  // leaves a key that differs from the record, and the next start ends here again.
  const publicKey = fileKey ?? (await makeKey(path));
  db.run("UPDATE node SET id = ?", [crypto.randomUUID()]);
  db.run("UPDATE node_key SET public_key = ?", [publicKey]);
  return { publicKey, newIdentity: true, recordWritten: true };
}

async function makeKey(path: string): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const privateKey = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // A name per process, so two writers never rename one temporary file.
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, privateKey, { mode: 0o600 });
  renameSync(temporary, path);
  return Buffer.from(publicKey).toString("base64url");
}

// The public key is derived from the private key, so the file alone says which key it is.
async function readPublicKey(path: string): Promise<string> {
  try {
    const privateKey = await crypto.subtle.importKey("pkcs8", readFileSync(path), { name: "Ed25519" }, true, ["sign"]);
    const jwk = await crypto.subtle.exportKey("jwk", privateKey);
    return jwk.x!;
  } catch {
    throw new Error(`the machine key at ${path} can't be read; move it aside to give this desk a new identity`);
  }
}
