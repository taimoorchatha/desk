// "N cores" beside a chat in the list and under its title, while its commands
// run: the sum over the last 10 s, rounded up (docs/spec/pool.md, "The chat's mark").
import { useSyncExternalStore } from "react";
import type { ChatHeaderProps, ThreadMarkProps } from "../../slots.tsx";
import { type Store, useStore } from "../../store.ts";
import "./pool.css";

// The server counts cores by the thread a command ran in; a chat is its first thread and its branches.
function coresOfChat(store: Store, thread: string): number {
  const { pool, threads } = store.get();
  if (!pool) return 0;
  const chatOf = (id: string) => threads.get(id)?.chat ?? id;
  const chat = chatOf(thread);
  return Object.entries(pool.cores).reduce((sum, [id, cores]) => (chatOf(id) === chat ? sum + cores : sum), 0);
}

function useChatCores(thread: string): number {
  const store = useStore();
  const snapshot = () => coresOfChat(store, thread);
  const subscribe = (fn: () => void) => {
    const stops = [store.subscribe("pool", fn), store.subscribe("threads", fn)];
    return () => stops.forEach((stop) => stop());
  };
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

const coresText = (cores: number) => `${cores} ${cores === 1 ? "core" : "cores"}`;

export function CoresMark({ thread }: ThreadMarkProps) {
  const cores = useChatCores(thread);
  if (cores === 0) return null;
  return <span className="peer-mark" title="What this chat's commands are using">{coresText(cores)}</span>;
}

export function CoresHeader({ thread }: ChatHeaderProps) {
  const cores = useChatCores(thread);
  if (cores === 0) return null;
  return <div className="pool-cores">This chat's commands are using {coresText(cores)}</div>;
}
