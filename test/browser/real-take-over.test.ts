// Taking over with the real, pinned Chromium (GitHub issue #109): the owner
// signs in on a test login page with a password and a one-time code, hands
// back, and the agent goes on signed in. Skips unless Chromium is installed,
// as real.test.ts does.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumPath } from "../../src/browser/install.ts";

const chromium = chromiumPath();
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-real-take-over-")));
for (const folder of ["home", "ws", "tmp"]) mkdirSync(join(base, folder));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const PASSWORD = "hunter2-owner-typed";
const CODE = "424242";

// Runs `desk browser-host`; a reply is the next line with an id, so live
// frames in between are kept apart.
function startHost() {
  const main = join(import.meta.dir, "../../src/main.ts");
  const env = { PATH: process.env.PATH ?? "", HOME: join(base, "home"), TMPDIR: join(base, "tmp") };
  const proc = Bun.spawn([process.execPath, "--no-env-file", main, "browser-host"], { env, cwd: base, stdin: "pipe", stdout: "pipe" });
  const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const lines: string[] = [];
  let buffered = "";
  let nextId = 1;
  const call = async (op: string, args: object): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }> => {
    proc.stdin.write(`${JSON.stringify({ id: nextId++, op, args })}\n`);
    for (;;) {
      while (!buffered.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the host exited");
        buffered += value;
      }
      const line = buffered.slice(0, buffered.indexOf("\n"));
      buffered = buffered.slice(line.length + 1);
      lines.push(line);
      const parsed = JSON.parse(line);
      if (parsed.event === undefined) return parsed;
    }
  };
  return { proc, call, lines };
}

// A login form at fixed places on the page, so the owner's clicks land on its
// fields. Its button lets Enter submit a form of two fields.
const LOGIN = `<!doctype html><form method="post" action="/login">
<input name="password" type="password" aria-label="Password" style="position:absolute;left:10px;top:10px;width:300px;height:30px">
<input name="code" autocomplete="one-time-code" aria-label="Code" style="position:absolute;left:10px;top:60px;width:300px;height:30px">
<button style="position:absolute;left:10px;top:110px">Sign in</button>
</form>`;

test.skipIf(!chromium)("the owner signs in with a password and a one-time code, hands back, and the agent goes on signed in", async () => {
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
      if (path === "/login" && req.method === "POST") {
        const form = await req.formData();
        const isRight = form.get("password") === PASSWORD && form.get("code") === CODE;
        if (!isRight) return html("Wrong password or code");
        return new Response(null, { status: 303, headers: { location: "/account?from=login", "set-cookie": "session=owner; Path=/; HttpOnly" } });
      }
      if (path === "/account") return html((req.headers.get("cookie") ?? "").includes("session=owner") ? "Signed in as the owner" : "Signed out");
      return html(LOGIN);
    },
  });
  const origin = `http://127.0.0.1:${site.port}`;
  const host = startHost();
  try {
    expect(await host.call("start", { chromium, workspace: join(base, "ws"), readEnvFiles: false, localPorts: [site.port] })).toMatchObject({ ok: true });
    expect(await host.call("navigate", { url: `${origin}/` })).toMatchObject({ ok: true });

    expect(await host.call("owner", { on: true })).toMatchObject({ ok: true });
    for (const input of [
      { kind: "click", x: 100, y: 25 },
      { kind: "text", text: PASSWORD },
      { kind: "click", x: 100, y: 75 },
      { kind: "text", text: CODE },
      { kind: "key", key: "Enter" },
    ]) expect(await host.call("input", input)).toMatchObject({ ok: true, result: { done: true } });
    let text = "";
    for (let tries = 0; tries < 50 && !text.includes("Signed in"); tries++) {
      await Bun.sleep(100);
      const read = await host.call("read", { as: "text" });
      text = String(read.result?.content ?? "");
    }
    expect(text).toContain("Signed in as the owner");
    // Frames came while the owner had the browser.
    expect(host.lines.some((line) => line.startsWith('{"event":"frame"'))).toBe(true);
    const handedBack = await host.call("owner", { on: false });
    expect(handedBack).toMatchObject({ ok: true, result: { owner: false, tab: { url: `${origin}/account` } } });

    // The agent's own calls go on with the owner's cookie, and can't type for the owner.
    await host.call("navigate", { url: `${origin}/account` });
    expect((await host.call("read", { as: "text" })).result?.content).toContain("Signed in as the owner");
    expect(await host.call("input", { kind: "text", text: "x" })).toMatchObject({ ok: false });
    for (const line of host.lines) {
      const isFrame = line.startsWith('{"event":"frame"');
      if (!isFrame) expect(line).not.toContain(PASSWORD);
    }
  } finally {
    host.proc.kill();
    site.stop(true);
  }
}, 60_000);

// A code field that only its label marks as one (desk's asked kind) and logs
// what is typed, and a plain notes field, on a GET form, so what is sent lands
// in the address.
const VERIFY = `<!doctype html><form method="get" action="/verify">
<input name="otp" inputmode="numeric" aria-label="Verification code" oninput="console.log('code now', this.value)" style="position:absolute;left:10px;top:10px;width:300px;height:30px">
<input name="note" aria-label="Notes" style="position:absolute;left:10px;top:60px;width:300px;height:30px">
<button style="position:absolute;left:10px;top:110px">Verify</button>
</form>`;

test.skipIf(!chromium)("what the owner typed into a code field stays out of the agent's reads, screenshots and addresses", async () => {
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => new Response(new URL(req.url).pathname === "/verify" ? "<p>Checked</p>" : VERIFY, { headers: { "content-type": "text/html" } }),
  });
  const origin = `http://127.0.0.1:${site.port}`;
  const host = startHost();
  try {
    expect(await host.call("start", { chromium, workspace: join(base, "ws"), readEnvFiles: false, localPorts: [site.port] })).toMatchObject({ ok: true });
    expect(await host.call("navigate", { url: `${origin}/?from=agent` })).toMatchObject({ ok: true, result: { url: `${origin}/?from=agent` } });
    expect(await host.call("owner", { on: true })).toMatchObject({ ok: true });
    for (const input of [{ kind: "click", x: 100, y: 25 }, { kind: "text", text: CODE }, { kind: "click", x: 100, y: 75 }, { kind: "text", text: "plain words" }]) {
      expect(await host.call("input", input)).toMatchObject({ ok: true });
    }
    expect(await host.call("owner", { on: false })).toMatchObject({ ok: true });
    const read = String((await host.call("read", { as: "snapshot" })).result?.content);
    expect(read).toContain('textbox "Verification code" [ref=e1]: (hidden by desk)');
    expect(read).toContain("plain words");
    expect(await host.call("screenshot", {})).toMatchObject({ ok: true, result: { jpeg: expect.any(String) } });
    expect(await host.call("console", {})).toMatchObject({ ok: true, result: { entries: [{ text: "(desk hid what the page logged while the owner had the browser)" }] } });

    // The owner sends the form in a second turn; the agent gets the address without its query.
    await host.call("owner", { on: true });
    await host.call("input", { kind: "click", x: 30, y: 120 });
    await Bun.sleep(500);
    expect(await host.call("owner", { on: false })).toMatchObject({ ok: true, result: { tab: { url: `${origin}/verify` } } });
    expect(await host.call("read", { as: "text" })).toMatchObject({ ok: true, result: { url: `${origin}/verify`, content: "Checked" } });
    for (const line of host.lines.filter((each) => !each.startsWith('{"event":"frame"'))) expect(line).not.toContain(CODE);
  } finally {
    host.proc.kill();
    site.stop(true);
  }
}, 60_000);

test.skipIf(!chromium)("a paste of 10,000 characters, the most the panel sends, lands at once as one insert", async () => {
  const page = `<!doctype html><textarea aria-label="Box" style="position:absolute;left:10px;top:10px;width:600px;height:300px"></textarea>`;
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(page, { headers: { "content-type": "text/html" } }) });
  const host = startHost();
  try {
    await host.call("start", { chromium, workspace: join(base, "ws"), readEnvFiles: false, localPorts: [site.port] });
    await host.call("navigate", { url: `http://127.0.0.1:${site.port}/` });
    await host.call("owner", { on: true });
    await host.call("input", { kind: "click", x: 100, y: 50 });
    const started = performance.now();
    expect(await host.call("input", { kind: "paste", text: "x".repeat(10_000) })).toMatchObject({ ok: true });
    // Key by key this took over 10 s, desk's limit for a call, which closed the browser.
    expect(performance.now() - started).toBeLessThan(5_000);
    await host.call("owner", { on: false });
    expect(String((await host.call("read", { as: "snapshot" })).result?.content)).toContain("x".repeat(10_000));
  } finally {
    host.proc.kill();
    site.stop(true);
  }
}, 60_000);
