// A branch request carries its own id per kind of branch, so a lost answer to one never hands back another.
import { expect, test } from "bun:test";
import { answerWith, browserOn, click, forked, mount, requests } from "./branches-kit.tsx";

browserOn("#t-t1");

test("after a lost answer to Edit, Retry sends a different id, and repeating Edit sends the same one", async () => {
  answerWith((url) => {
    if (url.endsWith("/branch")) throw new TypeError("Failed to fetch");
  });
  const { page, done } = await mount(forked());
  await click(page, "Edit in new branch");
  await click(page, "Retry in new branch");
  await click(page, "Edit in new branch");
  const [edit, retry, editAgain] = requests.filter((each) => each.url.endsWith("/branch")).map((each) => each.body);
  expect([edit.how, retry.how, editAgain.how]).toEqual(["edit", "after", "edit"]);
  expect(retry.clientId).not.toBe(edit.clientId);
  expect(editAgain.clientId).toBe(edit.clientId);
  await done();
});
