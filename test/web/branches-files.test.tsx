// When later steps changed files, branching first asks whether the branch
// keeps the files as they are or rewinds them to this point.
import { expect, test } from "bun:test";
import { act } from "react";
import { answerWith, browserOn, click, event, forked, mount, propsOf, requests } from "./branches-kit.tsx";

browserOn("#t-t1");

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const call = { type: "tool_use", id: "call1", name: "write_file", input: {} };
// Main went on after the fork point, and a step of it wrote a file.
const laterStep = () => [
  event("t1", "msg.user", { text: "write it", clientId: "c9" }, "q3"),
  event("t1", "execution.started", { executionId: "x2" }),
  event("t1", "msg.assistant", { executionId: "x2", model: "m", content: [call], stopReason: "tool_use", usage }),
  event("t1", "tool.started", { executionId: "x2", callId: "call1", name: "write_file", input: {}, title: "write", kind: "edit" }),
  event("t1", "checkpoint.created", { executionId: "x2", step: 1, commit: "abc" }, "cp2"),
  event("t1", "tool.ended", { executionId: "x2", callId: "call1", status: "completed", output: "ok", ms: 1 }),
  event("t1", "execution.ended", { executionId: "x2", outcome: "done" }),
];

const branchPosts = () => requests.filter((each) => each.url === "/api/threads/t1/branch");
const rewindRadio = (node: any) => node.tagName === "input" && node.parentNode.textContent.includes("Rewind files");
const submit = (page: any) => act(async () => propsOf(page, (node) => node.tagName === "form").onSubmit({ preventDefault() {} }));

test("with later changed files it asks first, and rewinding sends the list it showed", async () => {
  answerWith((url) => (url.endsWith("/changes") ? Response.json({ files: ["a.txt", "b.txt"] }) : Response.json({ thread: "t3" })));
  const { page, done } = await mount(forked("dog names", laterStep));
  await click(page, "Branch from here");
  expect(branchPosts()).toHaveLength(0);
  expect(page.textContent).toContain("2 files: a.txt, b.txt");
  await act(async () => propsOf(page, rewindRadio).onChange());
  await submit(page);
  expect(branchPosts()[0]!.body).toMatchObject({ at: "a1", how: "after", files: "rewind", checkpointFiles: ["a.txt", "b.txt"] });
  await done();
});

test("keeping the files sends no rewind, and the server's new list replaces a stale one", async () => {
  let rewinds = 0;
  answerWith((url) => {
    if (url.endsWith("/changes")) return Response.json({ files: ["a.txt"] });
    if (!url.endsWith("/branch")) return undefined;
    return ++rewinds === 1 ? Response.json({ files: ["a.txt", "c.txt"] }, { status: 412 }) : Response.json({ thread: "t3" });
  });
  const { page, done } = await mount(forked("dog names", laterStep));
  await click(page, "Branch from here");
  await act(async () => propsOf(page, rewindRadio).onChange());
  await submit(page);
  expect(page.textContent).toContain("Files changed since this list was shown");
  expect(page.textContent).toContain("a.txt, c.txt");
  await act(async () => propsOf(page, (node) => node.tagName === "input" && node.parentNode.textContent.includes("Keep")).onChange());
  await submit(page);
  expect(branchPosts()[1]!.body.files).toBeUndefined();
  await done();
});

test("with no later steps, or no file differing, it branches at once", async () => {
  answerWith((url) => (url.endsWith("/changes") ? Response.json({ files: [] }) : Response.json({ thread: "t3" })));
  const { page, done } = await mount(forked("dog names", laterStep));
  await click(page, "Branch from here");
  expect(branchPosts()).toHaveLength(1);
  expect(page.textContent).not.toContain("Keep files");
  await done();
});

// UAT run TE (G225): the form promised an undo, but the rewound notice has no button.
test("the form doesn't promise an undo, and its own class keeps the radios small", async () => {
  answerWith((url) => (url.endsWith("/changes") ? Response.json({ files: ["a.txt"] }) : Response.json({ thread: "t3" })));
  const { page, done } = await mount(forked("dog names", laterStep));
  await click(page, "Branch from here");
  await act(async () => propsOf(page, rewindRadio).onChange());
  expect(page.textContent).toContain("Files change for this chat and any other chat in the folder.");
  expect(page.textContent).not.toContain("undo");
  expect(propsOf(page, (node) => node.tagName === "form").className).toContain("branch-files");
  await done();
});
