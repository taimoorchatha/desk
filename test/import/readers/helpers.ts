import type { ChatReader, ImportedChat, ReadProblem } from "../../../src/import/form.ts";

export async function readAll(reader: ChatReader, path: string, signal?: AbortSignal) {
  const chats: ImportedChat[] = [];
  const problems: ReadProblem[] = [];
  for await (const found of reader.read(path, { signal })) {
    if ("problem" in found) problems.push(found);
    else chats.push(found);
  }
  return { chats, problems };
}
