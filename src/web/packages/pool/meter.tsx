// The meter above the main area: how the machine is doing, in words first and
// colour second, and what desk is using of it. Text only, never HTML.
import { useSyncExternalStore } from "react";
import type { PoolState } from "../../../types.ts";
import type { StatusItemProps } from "../../slots.tsx";
import { usePool, type Store } from "../../store.ts";
import "./pool.css";

// A number, so a change to anything else in the threads re-renders nothing.
function useAgentsRunning(store: Store): number {
  const snapshot = () => [...store.get().threads.values()].filter((thread) => thread.running).length;
  return useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot);
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

export function meterText(pool: PoolState, agents: number): string {
  const strain = pool.reason === "" ? pool.strain : `${pool.strain} · ${pool.reason}`;
  const work = `${plural(agents, "agent")} running · ${plural(pool.commands, "command")} running`;
  return `${strain} · ${work} · desk ${pool.deskPercent}% of CPU · memory ${pool.memoryPercent}%`;
}

export function PoolMeter({ store }: StatusItemProps) {
  const pool = usePool(store);
  const agents = useAgentsRunning(store);
  if (!pool) return null;
  const detail = `The machine's CPU is ${pool.totalPercent}% busy. Open Activity.`;
  return (
    <a className="pool-meter" href="#activity" data-strain={pool.strain} title={detail}>
      {meterText(pool, agents)}
    </a>
  );
}
