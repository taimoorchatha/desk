import { expect, test } from "bun:test";
import { scanSecrets } from "../../src/import/secrets.ts";

// Every key is built at run time from a prefix and filler, so no real-looking
// key sits in this file for a secret scanner to find.
const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const filler = (n: number) => Array.from({ length: n }, (_, i) => ALPHABET[(i * 7) % 62]).join("");
const upperFiller = (n: number) => "Q7ZX".repeat(n).slice(0, n);

const samples: [kind: string, secret: string][] = [
  ["anthropic key", "sk-" + "ant-" + filler(30)],
  ["openai key", "sk-" + filler(30)],
  ["openai key", "sk-" + "proj-" + filler(30)],
  ["aws access key", "AK" + "IA" + upperFiller(16)],
  ["aws access key", "AS" + "IA" + upperFiller(16)],
  ["github token", "gh" + "p_" + filler(36)],
  ["github token", "github" + "_pat_" + filler(50)],
  ["slack token", "xo" + "xb-" + "1234567890-abcdef"],
  ["stripe key", "sk_" + "live_" + filler(20)],
  ["google key", "AI" + "za" + filler(35)],
  ["jwt", "ey" + "J" + filler(12) + ".ey" + "J" + filler(12) + "." + filler(20)],
];

test.each(samples)("%s is replaced and the value is gone", (kind, secret) => {
  const { text, findings } = scanSecrets(`before ${secret} after`, "replace");
  expect(text).toBe(`before [redacted: ${kind}] after`);
  expect(findings).toHaveLength(1);
  expect(findings[0]).toMatchObject({ kind, replaced: true, length: secret.length, start: 7 });
});

test("masks show a short public prefix and the length, never the value", () => {
  for (const [, secret] of samples) {
    const finding = scanSecrets(secret, "replace").findings[0]!;
    expect(finding.mask).toContain(`(${secret.length} chars)`);
    expect(finding.mask).not.toContain(secret);
    expect(finding.mask.length).toBeLessThan(secret.length);
  }
  const anthropic = scanSecrets("sk-" + "ant-" + filler(30), "replace").findings[0]!;
  expect(anthropic.mask).toBe("sk-ant-… (37 chars)");
});

test("near-misses are left alone", () => {
  const nearMisses = [
    "sk-short",
    "task-management-configuration-file-name",
    "AK" + "IA" + "TOOSHORT",
    "AK" + "IA" + upperFiller(17),
    "gh" + "p_" + filler(10),
    "ey" + "J" + filler(12) + ".notajwt",
    "sk_" + "test_" + filler(20),
    "TOKEN: short",
    "the password is in the vault",
  ];
  for (const sample of nearMisses) {
    const { text, findings } = scanSecrets(sample, "replace");
    expect(text).toBe(sample);
    expect(findings).toEqual([]);
  }
});

test("a private key block is replaced from BEGIN to END", () => {
  const block = "-----BEGIN RSA " + "PRIVATE KEY-----\n" + filler(60) + "\n-----END RSA " + "PRIVATE KEY-----";
  const { text } = scanSecrets(`cat key.pem\n${block}\nnext line`, "replace");
  expect(text).toBe("cat key.pem\n[redacted: private key]\nnext line");
});

test("a private key cut off before its END line is replaced to the end of the text", () => {
  const cut = "-----BEGIN " + "PRIVATE KEY-----\n" + filler(60);
  expect(scanSecrets(`x\n${cut}`, "replace").text).toBe("x\n[redacted: private key]");
});

test("an assignment replaces the value only", () => {
  const out = scanSecrets("DB_PASSWORD=" + filler(12) + "\nAPI_KEY: " + filler(10), "replace");
  expect(out.text).toBe("DB_PASSWORD=[redacted: secret assignment]\nAPI_KEY: [redacted: secret assignment]");
  expect(out.findings).toHaveLength(2);
});

test("aws secret key is replaced after its name", () => {
  const secret = "aws_secret_access_key = " + filler(40);
  expect(scanSecrets(secret, "replace").text).toBe("aws_secret_access_key = [redacted: aws secret key]");
});

test("a known key inside an assignment is one match, the more specific kind", () => {
  const out = scanSecrets("ANTHROPIC_API_KEY=" + "sk-" + "ant-" + filler(30), "replace");
  expect(out.text).toBe("ANTHROPIC_API_KEY=[redacted: anthropic key]");
  expect(out.findings).toHaveLength(1);
});

test("flag mode writes the text as it was and still lists every match", () => {
  const key = "sk-" + "ant-" + filler(30);
  const input = `KEY ${key} and ${"gh" + "p_" + filler(36)}`;
  const { text, findings } = scanSecrets(input, "flag");
  expect(text).toBe(input);
  expect(findings.map((f) => f.kind)).toEqual(["anthropic key", "github token"]);
  expect(findings.every((f) => !f.replaced)).toBe(true);
});

test("a long random string is flagged, never replaced", () => {
  const random = filler(40);
  const { text, findings } = scanSecrets(`id ${random} end`, "replace");
  expect(text).toBe(`id ${random} end`);
  expect(findings).toMatchObject([{ kind: "long random string", replaced: false, length: 40 }]);
});

test("hashes, words and paths are not flagged as random strings", () => {
  const hex = "0123456789abcdef".repeat(4);
  const identifier = "someVeryLongCamelCaseFunctionNameThatKeepsGoing";
  const path = "src/components/chat-view/thread-list/item-row";
  for (const sample of [hex, identifier, path]) expect(scanSecrets(sample, "replace").findings).toEqual([]);
});

test("scanning replaced text again finds nothing more", () => {
  const first = scanSecrets("TOKEN=" + filler(12) + " " + "sk-" + filler(30), "replace").text;
  const second = scanSecrets(first, "replace");
  expect(second.text).toBe(first);
  expect(second.findings).toEqual([]);
});

test("findings come back in text order with offsets into the original text", () => {
  const a = "sk-" + filler(30);
  const b = "gh" + "p_" + filler(36);
  const { findings } = scanSecrets(`${b} then ${a}`, "replace");
  expect(findings.map((f) => f.start)).toEqual([0, b.length + 6]);
});

test("a long run of keyword-like text scans in linear time", () => {
  for (const unit of ["TOKEN", "SECRET_", "PASSWORD"]) {
    const started = performance.now();
    scanSecrets(unit.repeat(Math.ceil(32_000 / unit.length)), "replace", "prose");
    expect(performance.now() - started).toBeLessThan(250);
  }
});

test("a quoted assignment value is replaced whole, spaces and all", () => {
  const spaced = scanSecrets('PASSWORD="correct horse battery staple" next', "replace").text;
  expect(spaced).toBe("PASSWORD=[redacted: secret assignment] next");
  const short = scanSecrets('DB_PASSWORD="my dog is called rex"', "replace").text;
  expect(short).toBe("DB_PASSWORD=[redacted: secret assignment]");
});

test("an assignment is found when a quote follows the name, as in JSON or a Python dict", () => {
  const json = scanSecrets('{"DB_PASSWORD": "Sup3rS3cretValue"}', "replace");
  expect(json.text).toBe('{"DB_PASSWORD": [redacted: secret assignment]}');
  const dict = scanSecrets("{'API_KEY': 'Sup3rS3cretValue'}", "replace");
  expect(dict.text).toBe("{'API_KEY': [redacted: secret assignment]}");
});

test("a key right after a JSON newline escape is replaced", () => {
  for (const [kind, secret] of samples) {
    const json = JSON.stringify({ content: "x\n" + secret });
    const { text, findings } = scanSecrets(json, "replace");
    expect(text).not.toContain(secret);
    expect(findings.map((f) => f.kind)).toContain(kind);
  }
});

test("a key after a URL-encoded equals sign is replaced", () => {
  const key = "sk-" + "ant-" + filler(30);
  expect(scanSecrets(`?key%3D${key}`, "replace").text).toBe("?key%3D[redacted: anthropic key]");
});

test("aws sts JSON loses the secret and the session token, not only the key id", () => {
  const secret = filler(40);
  const token = filler(120);
  const json = `{"AccessKeyId":"AS${"IA"}${upperFiller(16)}","SecretAccessKey":"${secret}","SessionToken":"${token}"}`;
  const { text, findings } = scanSecrets(json, "replace");
  expect(text).not.toContain(secret);
  expect(text).not.toContain(token);
  expect(findings.map((f) => f.kind)).toEqual(["aws access key", "aws secret key", "aws session token"]);
});

test("an armored PGP secret key block is replaced", () => {
  const block = "-----BEGIN PGP PRIVATE KEY" + " BLOCK-----\n" + filler(60) + "\n-----END PGP PRIVATE KEY" + " BLOCK-----";
  expect(scanSecrets(`gpg:\n${block}\ndone`, "replace").text).toBe("gpg:\n[redacted: private key]\ndone");
});

test("public keys and certificates are not private keys", () => {
  for (const kind of ["PUBLIC KEY", "CERTIFICATE"]) {
    const block = `-----BEGIN ${kind}-----\n${filler(60)}\n-----END ${kind}-----`;
    expect(scanSecrets(block, "replace").findings.filter((f) => f.kind === "private key")).toEqual([]);
  }
});

test("a mentioned private-key header does not wipe the text after it", () => {
  const prose = "Your key file should start with -----BEGIN RSA " + "PRIVATE KEY----- on its own line. " + "Then more words. ".repeat(500);
  expect(scanSecrets(prose, "replace").text).toContain("on its own line. " + "Then more words. ".repeat(500));
});

test("a truncated key, plain or JSON-escaped, is still replaced after its header", () => {
  const header = "-----BEGIN PRIVATE " + "KEY-----";
  expect(scanSecrets(`x\n${header}\n${filler(60)}`, "replace").text).toBe("x\n[redacted: private key]");
  const escaped = scanSecrets(JSON.stringify({ k: `${header}\n${filler(60)}\n` }), "replace").text;
  expect(escaped).not.toContain(filler(60));
});

test("many private-key headers without an END line scan in linear time", () => {
  const started = performance.now();
  scanSecrets(("-----BEGIN PRIVATE " + "KEY----- ").repeat(4000), "replace");
  expect(performance.now() - started).toBeLessThan(250);
});

test("thousands of findings scan in linear time", () => {
  const key = (i: number) => "sk-" + filler(30 + (i % 7)) + String(i).padStart(5, "0");
  const manyKeys = Array.from({ length: 16_000 }, (_, i) => key(i)).join(" ");
  const started = performance.now();
  const { findings } = scanSecrets(manyKeys, "replace");
  expect(findings).toHaveLength(16_000);
  expect(performance.now() - started).toBeLessThan(1000);
});

test("most random 32-character tokens are flagged", () => {
  let seed = 12345;
  const nextIndex = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * 62);
  };
  const tokens = Array.from({ length: 1000 }, () => Array.from({ length: 32 }, () => ALPHABET[nextIndex()]).join(""));
  const flagged = tokens.filter((t) => scanSecrets(t, "replace").findings.length === 1);
  expect(flagged.length / tokens.length).toBeGreaterThan(0.95);
});

// Audit 2, MEMA-3: memory notes are prose, so key names come in any case and
// credentials come inside URLs.
test("lowercase and prose key names are found in prose", () => {
  const value = "Hunter2" + "Hunter2!";
  const prose = [`The staging db password is ${value}`, `staging password: ${value}`, `db_password = ${value}`, `Api_Key: ${value}`];
  for (const sample of prose) {
    const { text, findings } = scanSecrets(sample, "replace", "prose");
    expect(text).not.toContain(value);
    expect(findings.map((f) => f.kind)).toEqual(["secret assignment"]);
  }
});

test("a password inside a URL is replaced, the rest of the URL kept", () => {
  const url = "postgres://admin:" + "S3cret" + "Passw0rd@db.example.com/prod";
  const { text, findings } = scanSecrets(`Postgres URL ${url}`, "replace");
  expect(text).toBe("Postgres URL postgres://admin:[redacted: password in url]@db.example.com/prod");
  expect(findings.map((f) => f.kind)).toEqual(["password in url"]);
  const assigned = scanSecrets(`DATABASE_URL=${url}`, "replace").text;
  expect(assigned).toBe("DATABASE_URL=postgres://admin:[redacted: password in url]@db.example.com/prod");
});

test("prose that only mentions a secret is left alone", () => {
  const notes = [
    "the token is regenerated weekly by CI",
    "the password is stored in the keychain",
    "Connect to https://db.example.com:5432/prod",
    "email me at someone@example.com",
    "ssh://git@github.com/owner/repo.git",
  ];
  for (const sample of notes) expect(scanSecrets(sample, "replace", "prose").findings).toEqual([]);
});

// Import's replace mode writes over the only copy desk may keep, and hashes the
// result: lowercase names there are code, never a secret's name.
test("ordinary code passes import's replace mode unchanged", () => {
  const code = [
    "const token = z.string().min(1).max(20_000);",
    "tokenizer = AutoTokenizer.from_pretrained(model_name)",
    "input_tokens: usage.input_tokens,",
    "password_hash = bcrypt.hashpw(password, salt)",
    "const tokensSchema = z.array(tokenSchema);",
    "secretsManager = boto3.client('secretsmanager')",
    "the password is Hunter2Hunter2!",
  ];
  for (const sample of code) expect(scanSecrets(sample, "replace")).toEqual({ text: sample, findings: [] });
  expect(scanSecrets("DB_PASSWORD=" + filler(12), "replace").text).toBe("DB_PASSWORD=[redacted: secret assignment]");
});

test("long lowercase runs and many URL schemes scan in linear time", () => {
  for (const unit of ["token", "password is ", "a://b:", "x://"]) {
    const started = performance.now();
    scanSecrets(unit.repeat(Math.ceil(32_000 / unit.length)), "replace", "prose");
    expect(performance.now() - started).toBeLessThan(250);
  }
});
