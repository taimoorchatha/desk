// Settings → Memory (docs/spec/memory.md, decision 10, which observational-
// memory.md decision 9 keeps): the memories chats start with.
import { MemoryList } from "./list.tsx";
import "./memory.css";

export function MemorySection() {
  return (
    <section className="settings-section memory-settings">
      <h2>Memory</h2>
      <MemoryList />
    </section>
  );
}
