// The owner renames and archives threads through the threads routes.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { listThreads, threadEvents } from "../../src/store/events.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;

beforeEach(() => (desk = startDesk()));
afterEach(() => desk.stop());

async function newThread(): Promise<string> {
  const res = await desk.api("/api/threads", {});
  return ((await res.json()) as { id: string }).id;
}

function ofType(thread: string, type: string) {
  return threadEvents(desk.db, thread).filter((event) => event.type === type);
}

test("a rename appends one thread.renamed, publishes it, and retitles the thread", async () => {
  const id = await newThread();
  const published: string[] = [];
  desk.bus.subscribe((frame) => frame.type === "event" && published.push(frame.event.type));

  const res = await desk.api(`/api/threads/${id}/rename`, { title: "  Fix the build " });

  expect(res.status).toBe(200);
  expect(ofType(id, "thread.renamed").map((event) => event.data)).toEqual([{ title: "Fix the build" }]);
  expect(published).toEqual(["thread.renamed"]);
  expect(listThreads(desk.db).find((thread) => thread.id === id)?.title).toBe("Fix the build");
});

test("renaming to the same title appends nothing", async () => {
  const id = await newThread();
  await desk.api(`/api/threads/${id}/rename`, { title: "Once" });
  await desk.api(`/api/threads/${id}/rename`, { title: "Once" });
  expect(ofType(id, "thread.renamed").length).toBe(1);
});

test("a rename is refused for an empty or too long title, and for no such thread", async () => {
  const id = await newThread();
  expect((await desk.api(`/api/threads/${id}/rename`, { title: "   " })).status).toBe(400);
  expect((await desk.api(`/api/threads/${id}/rename`, { title: "x".repeat(201) })).status).toBe(400);
  expect((await desk.api(`/api/threads/${id}/rename`, {})).status).toBe(400);
  expect((await desk.api("/api/threads/nope/rename", { title: "x" })).status).toBe(404);
  expect(ofType(id, "thread.renamed")).toEqual([]);
});

const archive = (id: string, archived: unknown) => desk.api(`/api/threads/${id}/archive`, { archived });

test("archiving appends thread.archived and marks the summary; restoring clears it", async () => {
  const id = await newThread();
  expect((await archive(id, true)).status).toBe(200);
  await archive(id, true);
  expect(ofType(id, "thread.archived").map((event) => event.data)).toEqual([{ archived: true }]);
  const listed = async () => ((await (await desk.api("/api/threads")).json()) as { id: string; archived?: boolean }[]).find((t) => t.id === id);
  expect((await listed())?.archived).toBe(true);

  expect((await archive(id, false)).status).toBe(200);
  expect(ofType(id, "thread.archived").map((event) => event.data)).toEqual([{ archived: true }, { archived: false }]);
  expect(await listed()).not.toHaveProperty("archived");
});

test("archiving is refused while the thread replies, and restoring is not", async () => {
  const id = await newThread();
  await archive(id, true);
  desk.running.add(id);
  expect((await archive(id, false)).status).toBe(200);
  const refused = await archive(id, true);
  expect(refused.status).toBe(409);
  expect(await refused.text()).toBe("Stop the reply before archiving this thread");
  expect(ofType(id, "thread.archived").length).toBe(2);
});

test("an archive needs a boolean and a thread", async () => {
  const id = await newThread();
  expect((await archive(id, "yes")).status).toBe(400);
  expect((await archive("nope", true)).status).toBe(404);
  expect(ofType(id, "thread.archived")).toEqual([]);
});

// A POST whose body is held until `send` is called, so another request can land in between.
function slowPost(path: string, body: unknown) {
  let send = () => {};
  const held = new Promise<void>((resolve) => (send = resolve));
  const stream = new ReadableStream({
    async pull(controller) {
      await held;
      controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      controller.close();
    },
  });
  const headers = { ...desk.headers, "content-type": "application/json" };
  const response = fetch(`http://${desk.host}${path}`, { method: "POST", headers, body: stream, duplex: "half" } as RequestInit);
  return { response, send };
}

test("a rename whose body arrives after another rename still lands", async () => {
  const id = await newThread();
  await desk.api(`/api/threads/${id}/rename`, { title: "First" });
  const slow = slowPost(`/api/threads/${id}/rename`, { title: "First" });
  await Bun.sleep(50);
  await desk.api(`/api/threads/${id}/rename`, { title: "Second" });
  slow.send();
  expect((await slow.response).status).toBe(200);
  expect(ofType(id, "thread.renamed").map((event) => event.data)).toEqual([{ title: "First" }, { title: "Second" }, { title: "First" }]);
});

test("an archive whose body arrives after another archive appends nothing more", async () => {
  const id = await newThread();
  const slow = slowPost(`/api/threads/${id}/archive`, { archived: true });
  await Bun.sleep(50);
  await archive(id, true);
  slow.send();
  expect((await slow.response).status).toBe(200);
  expect(ofType(id, "thread.archived").length).toBe(1);
});
