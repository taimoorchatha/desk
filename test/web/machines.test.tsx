import { afterEach, expect, jest, test } from "bun:test";
import { act, type ReactElement } from "react";
import { MachinesSection, type Machine } from "../../src/web/packages/machines/list.tsx";
import { Setup, type SetupView, type Step } from "../../src/web/packages/machines/setup.tsx";
import { installDom } from "./dom.ts";

// A fake desk: answers "METHOD path" from the table and records each request.
type Answer = unknown | ((body: any) => unknown);
let requests: { route: string; body?: any }[] = [];
function fakeDesk(table: Record<string, Answer>) {
  requests = [];
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const route = `${init?.method ?? "GET"} ${path}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push(body === undefined ? { route } : { route, body });
    const answer = table[route];
    if (answer === undefined) return new Response("no such route", { status: 404 });
    const value = typeof answer === "function" ? await answer(body) : answer;
    return value instanceof Response ? value : Response.json(value);
  }) as typeof fetch;
}
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

let dom: ReturnType<typeof installDom> | null = null;
let root: any = null;
async function render(element: ReactElement) {
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(element));
  return dom.container;
}
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  dom?.uninstall();
  root = dom = null;
});

function all(node: any, match: (node: any) => boolean): any[] {
  const own = node.nodeType === 1 && match(node) ? [node] : [];
  return [...own, ...(node.childNodes ?? []).flatMap((child: any) => all(child, match))];
}
const tagged = (node: any, tag: string) => all(node, (each) => each.tagName === tag);
const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function button(node: any, label: string) {
  return tagged(node, "button").find((each) => each.textContent === label);
}
async function click(node: any, label: string) {
  await act(async () => props(button(node, label)).onClick());
}

const box: Machine = { id: "m1", name: "box", dest: "alice@box", port: 14151, state: "ready", version: "0.1.0", laptopVersion: "0.1.0" };

test("a card shows the machine, and 'update available' only when its desk differs from this laptop's", async () => {
  const older = { ...box, id: "m2", name: "mini", version: "0.0.9" };
  fakeDesk({ "GET /api/machines": { machines: [box, older] } });
  const page = await render(<MachinesSection />);
  const cards = all(page, (each) => each.attributes?.class === "machine-card");
  expect(cards[0].textContent).toContain("alice@box");
  expect(cards[0].textContent).toContain("ready");
  expect(cards[0].textContent).not.toContain("update available");
  expect(cards[1].textContent).toContain("desk 0.0.9 there, 0.1.0 here");
  expect(cards[1].textContent).toContain("update available");
  for (const label of ["Open", "Update", "Remove"]) expect(button(cards[0], label)).toBeDefined();
});

test("Add refuses a destination that isn't [user@]host before asking desk, and posts one that is", async () => {
  fakeDesk({ "GET /api/machines": { machines: [] }, "POST /api/machines": { id: "m1" } });
  const page = await render(<MachinesSection />);
  const input = tagged(page, "input")[0];
  const form = tagged(page, "form")[0];
  for (const dest of ["-oProxyCommand=touch", "a;touch /tmp/x", "box:22"]) {
    await act(async () => props(input).onChange({ target: { value: dest } }));
    await act(async () => props(form).onSubmit({ preventDefault() {} }));
    expect(page.textContent).toContain("~/.ssh/config");
  }
  expect(requests).toEqual([{ route: "GET /api/machines" }]);
  await act(async () => props(input).onChange({ target: { value: "alice@box.example" } }));
  await act(async () => props(form).onSubmit({ preventDefault() {} }));
  expect(requests.slice(1, 3)).toEqual([{ route: "POST /api/machines", body: { dest: "alice@box.example" } }, { route: "GET /api/machines" }]);
});

const code = "a".repeat(64);
for (const url of ["https://evil.example/", "http://127.0.0.1:1/setup?code=zz", `http://127.0.0.1:14151/setup?code=${code}&next=x`]) {
  test(`Open shows no link for ${url}`, async () => {
    fakeDesk({ "GET /api/machines": { machines: [box] }, "POST /api/machines/m1/open": { url } });
    const page = await render(<MachinesSection />);
    await click(page, "Open");
    expect(tagged(page, "a")).toEqual([]);
  });
}

test("Open links to a sign-in URL in a new tab that can't reach back", async () => {
  const url = `http://127.0.0.1:14151/setup?code=${code}`;
  fakeDesk({ "GET /api/machines": { machines: [box] }, "POST /api/machines/m1/open": { url } });
  const page = await render(<MachinesSection />);
  await click(page, "Open");
  const link = tagged(page, "a")[0];
  expect([link.attributes.href, link.attributes.target, link.attributes.rel]).toEqual([url, "_blank", "noopener noreferrer"]);
});

function step(id: string, kind: Step["kind"], more: Partial<Step> = {}): Step {
  return { id, title: `the ${id} step`, why: `why ${id}`, kind, commands: [`ssh alice@box ${id}`], state: "waiting", ...more };
}
function setup(current: Step, more: Partial<SetupView> = {}): SetupView {
  const steps = [step("config", "run", { state: "done" }), current, step("tunnel", "run", { state: "pending" })];
  return { kind: "add", auto: false, current: current.id, done: false, steps, output: [], ...more };
}
const answers = () => requests.filter((each) => each.route.endsWith("/answer"));
const checkboxes = (node: any) => tagged(node, "input").filter((each) => props(each).type === "checkbox");

test("Add opens the setup, which lists every step, then the current one as a card with its commands", async () => {
  fakeDesk({ "GET /api/machines": { machines: [] }, "POST /api/machines": { id: "m1" }, "GET /api/machines/m1/setup": setup(step("read", "run")) });
  const page = await render(<MachinesSection />);
  await act(async () => props(tagged(page, "input")[0]).onChange({ target: { value: "alice@box" } }));
  await act(async () => props(tagged(page, "form")[0]).onSubmit({ preventDefault() {} }));
  expect(tagged(page, "li").map((each) => each.textContent)).toEqual(["the config step done", "the read step waiting", "the tunnel step pending"]);
  const card = all(page, (each) => each.attributes?.class === "machine-step")[0];
  expect(card.textContent).toContain("why read");
  expect(tagged(card, "pre")[0].textContent).toBe("ssh alice@box read");
  expect(tagged(card, "summary")[0].textContent).toBe("desk's ssh options");
  await click(card, "Run");
  expect(answers()).toEqual([{ route: "POST /api/machines/m1/answer", body: { step: "read", answer: "run" } }]);
});

test("output that looks like HTML renders as text", async () => {
  const output = ["<img src=x onerror=alert(1)>", "<script>alert(2)</script>"];
  fakeDesk({ "GET /api/machines/m1/setup": setup(step("read", "run"), { output }) });
  const page = await render(<Setup id="m1" onClose={() => {}} />);
  expect(tagged(page, "img")).toEqual([]);
  expect(tagged(page, "script")).toEqual([]);
  expect(all(page, (each) => each.attributes?.class === "machine-output")[0].textContent).toBe(output.join("\n"));
});

test("the output box says which lines the box printed", async () => {
  fakeDesk({ "GET /api/machines/m1/setup": setup(step("read", "run"), { output: ["$ ssh alice@box true", "| hello"] }) });
  const page = await render(<Setup id="m1" onClose={() => {}} />);
  expect(page.textContent).toContain("Lines that start with | are what the box printed");
});

test("a step to run yourself shows its line with Copy, and no switch to run the rest unasked", async () => {
  const line = "ssh -t alice@box sudo loginctl enable-linger alice";
  fakeDesk({ "GET /api/machines/m1/setup": setup(step("linger", "you-run", { commands: [line] })), "POST /api/machines/m1/answer": setup(step("service", "run")) });
  const page = await render(<Setup id="m1" onClose={() => {}} />);
  expect(tagged(page, "pre")[0].textContent).toBe(line);
  expect(button(page, "Copy")).toBeDefined();
  expect(button(page, "Run")).toBeUndefined();
  expect(button(page, "Skip")).toBeUndefined();
  expect(checkboxes(page)).toEqual([]);
  await click(page, "I ran it");
  expect(answers()).toEqual([{ route: "POST /api/machines/m1/answer", body: { step: "linger", answer: "ran" } }]);
});

test("run the rest unasked: sent only on a click, and a badge shows while it's on", async () => {
  fakeDesk({ "GET /api/machines/m1/setup": setup(step("read", "run")), "POST /api/machines/m1/answer": setup(step("read", "run"), { auto: true }) });
  const page = await render(<Setup id="m1" onClose={() => {}} />);
  expect(all(page, (each) => each.attributes?.class === "badge danger")).toEqual([]);
  expect(answers()).toEqual([]);
  await act(async () => props(checkboxes(page)[0]).onChange());
  expect(answers()).toEqual([{ route: "POST /api/machines/m1/answer", body: { step: "read", answer: "auto" } }]);
  const badge = all(page, (each) => each.attributes?.class === "badge danger")[0];
  expect(badge.textContent).toBe("Running the remaining steps without asking");
});

const shown = { type: "ED25519", sha256: "SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8", yours: "differs" };

test("the trust card shows the key and how to check it, and Trust posts the fingerprint it showed", async () => {
  fakeDesk({ "GET /api/machines/m1/setup": setup(step("host-key", "trust", { fingerprint: shown })), "POST /api/machines/m1/answer": setup(step("login", "run")) });
  const page = await render(<Setup id="m1" onClose={() => {}} />);
  const fingerprint = all(page, (each) => each.attributes?.class === "fingerprint")[0];
  expect(fingerprint.textContent).toBe(`ED25519 ${shown.sha256}`);
  expect(all(page, (each) => each.attributes?.class === "error")[0].textContent).toContain("Differs from the key your own ssh trusts");
  expect(page.textContent).toContain("ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub");
  expect(checkboxes(page)).toEqual([]);
  expect(button(page, "Run")).toBeUndefined();
  await click(page, "Trust this key");
  expect(answers()).toEqual([{ route: "POST /api/machines/m1/answer", body: { step: "host-key", answer: "trust", fingerprint: shown.sha256 } }]);
});

test("a changed host key shows the old and new fingerprints and no Run button", async () => {
  const previous = { sha256: "SHA256:oldoldoldoldoldoldoldoldoldoldoldoldoldoldo", trustedAt: "2026-12-16" };
  fakeDesk({ "GET /api/machines": { machines: [{ ...box, state: "host-key-changed" }] }, "GET /api/machines/m1/setup": setup(step("host-key", "trust", { fingerprint: shown, previous })) });
  const page = await render(<MachinesSection />);
  await click(page, "Check the new key");
  const fingerprints = all(page, (each) => each.attributes?.class === "fingerprint").map((each) => each.textContent);
  expect(fingerprints).toEqual([previous.sha256, `ED25519 ${shown.sha256}`]);
  expect(page.textContent).toContain("someone may be in the middle");
  expect(button(page, "Run")).toBeUndefined();
  expect(button(page, "Trust this key")).toBeDefined();
});

for (const url of ["https://evil.example/", "http://127.0.0.1:1/setup?code=zz", `http://127.0.0.1:14151/setup?code=${code}&x=1`]) {
  test(`the open card shows no link for ${url}`, async () => {
    fakeDesk({ "GET /api/machines/m1/setup": setup(step("open", "open", { url })) });
    const page = await render(<Setup id="m1" onClose={() => {}} />);
    expect(tagged(page, "a")).toEqual([]);
  });
}

test("the open card links to the sign-in URL, says the box receives this laptop's cookie, and has no auto switch", async () => {
  const url = `http://127.0.0.1:14151/setup?code=${code}`;
  fakeDesk({ "GET /api/machines/m1/setup": setup(step("open", "open", { url })) });
  const page = await render(<Setup id="m1" onClose={() => {}} />);
  const link = tagged(page, "a")[0];
  expect([link.attributes.href, link.attributes.target, link.attributes.rel]).toEqual([url, "_blank", "noopener noreferrer"]);
  expect(page.textContent).toContain("also sends this laptop's desk cookie to the box");
  expect(checkboxes(page)).toEqual([]);
});

// Counts the setup reads after the first, as the clock moves on.
async function pollsAfter(ms: number) {
  const before = requests.filter((each) => each.route.endsWith("/setup")).length;
  await act(async () => jest.advanceTimersByTime(ms));
  return requests.filter((each) => each.route.endsWith("/setup")).length - before;
}

test("a running setup is read again every 500 ms, until it's done", async () => {
  jest.useFakeTimers();
  try {
    let reads = 0;
    fakeDesk({ "GET /api/machines/m1/setup": () => setup(step("read", "run"), { done: ++reads >= 3 }) });
    const page = await render(<Setup id="m1" onClose={() => {}} />);
    expect(await pollsAfter(499)).toBe(0);
    expect(await pollsAfter(1)).toBe(1);
    expect(await pollsAfter(500)).toBe(1);
    expect(page.textContent).toContain("Done.");
    expect(await pollsAfter(5000)).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test("polling stops once a host key is shown, so a later key can't replace the one the owner is checking", async () => {
  jest.useFakeTimers();
  try {
    const later = { ...shown, sha256: "SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" };
    const keys = [undefined, shown, later];
    let reads = 0;
    fakeDesk({
      "GET /api/machines/m1/setup": () => setup(step("host-key", "trust", { fingerprint: keys[Math.min(reads++, 2)] })),
      "POST /api/machines/m1/answer": setup(step("login", "run")),
    });
    const page = await render(<Setup id="m1" onClose={() => {}} />);
    expect(page.textContent).toContain("desk has no key from the box yet");
    expect(await pollsAfter(500)).toBe(1);
    expect(await pollsAfter(5000)).toBe(0);
    const fingerprints = all(page, (each) => each.attributes?.class === "fingerprint").map((each) => each.textContent);
    expect(fingerprints).toEqual([`ED25519 ${shown.sha256}`]);
    await click(page, "Trust this key");
    expect(answers()).toEqual([{ route: "POST /api/machines/m1/answer", body: { step: "host-key", answer: "trust", fingerprint: shown.sha256 } }]);
  } finally {
    jest.useRealTimers();
  }
});

test("opening another machine's setup starts fresh: the first one's poll can't land on it", async () => {
  jest.useFakeTimers();
  try {
    const after = (ms: number, view: SetupView) => new Promise((resolve) => setTimeout(() => resolve(view), ms));
    const first = { ...box, state: "added" };
    const second = { ...box, id: "m2", name: "mini", dest: "bob@mini", state: "added" };
    let firstReads = 0;
    // m1's poll fires at 500 ms and lands at 900, after m2's first view at 700.
    fakeDesk({
      "GET /api/machines": { machines: [first, second] },
      "GET /api/machines/m1/setup": () => (firstReads++ === 0 ? setup(step("read", "run")) : after(400, setup(step("read", "run")))),
      "GET /api/machines/m2/setup": () => after(700, setup(step("host-key", "trust", { fingerprint: shown }))),
      "POST /api/machines/m2/answer": setup(step("login", "run")),
    });
    const page = await render(<MachinesSection />);
    const cards = all(page, (each) => each.attributes?.class === "machine-card");
    await click(cards[0], "Show the steps");
    await click(cards[1], "Show the steps");
    for (let i = 0; i < 100; i++) await act(async () => jest.advanceTimersByTime(10));
    const reads = requests.filter((each) => each.route.endsWith("/setup")).map((each) => each.route);
    expect(reads).toEqual(["GET /api/machines/m1/setup", "GET /api/machines/m2/setup"]);
    expect(all(page, (each) => each.attributes?.class === "machine-setup")[0].textContent).toContain("On mini bob@mini");
    await click(page, "Trust this key");
    expect(answers()).toEqual([{ route: "POST /api/machines/m2/answer", body: { step: "host-key", answer: "trust", fingerprint: shown.sha256 } }]);
  } finally {
    jest.useRealTimers();
  }
});

test("closing the setup stops its polling", async () => {
  jest.useFakeTimers();
  try {
    fakeDesk({ "GET /api/machines/m1/setup": setup(step("read", "run")) });
    await render(<Setup id="m1" onClose={() => {}} />);
    expect(await pollsAfter(500)).toBe(1);
    await act(async () => root.unmount());
    root = null;
    expect(await pollsAfter(5000)).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test("a refusal shows desk's own words, and a failure says desk failed", async () => {
  const view = setup(step("read", "run"));
  fakeDesk({ "GET /api/machines/m1/setup": view, "POST /api/machines/m1/answer": new Response("No such step", { status: 409 }) });
  const page = await render(<Setup id="m1" onClose={() => {}} />);
  await click(page, "Run");
  expect(tagged(page, "p").find((each) => each.attributes.class === "error").textContent).toBe("No such step");
  fakeDesk({ "GET /api/machines/m1/setup": view, "POST /api/machines/m1/answer": new Response("disk full", { status: 500 }) });
  await click(page, "Stop");
  expect(tagged(page, "p").find((each) => each.attributes.class === "error").textContent).toBe("desk failed (500): disk full");
});
