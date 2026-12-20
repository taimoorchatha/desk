// The Activity page at #activity (docs/spec/pool.md, "Activity"): what the
// machine is doing, which chats are using it, what they cost, and what has
// run for long. The numbers the page can't work out itself come from
// GET /api/activity, read again every few seconds while the page is open.
import { useEffect, useState, useSyncExternalStore } from "react";
import type { Activity } from "../../../pool/activity.ts";
import { deskFetch } from "../../api.ts";
import { type Store, usePool, useStore } from "../../store.ts";
import "./activity.css";
import { MemorySection } from "../memory/activity.tsx";
import { HourSection } from "./hour.tsx";
import { chatRows, serviceRows } from "./rows.ts";
import { UsageSection, usageLines } from "./usage.tsx";
import { ChatsSection, NowSection, RateLimitsSection, ServicesSection } from "./sections.tsx";

const REFRESH_MS = 3000;

function useActivity(): { activity: Activity | null; failed: boolean; now: number } {
  const [read, setRead] = useState<{ activity: Activity | null; failed: boolean; now: number }>({ activity: null, failed: false, now: Date.now() });
  useEffect(() => {
    let isOpen = true;
    async function load() {
      // A hidden tab isn't looking; the first tick after it is shown reads again
      if (document.hidden) return;
      const res = await deskFetch("/api/activity").catch(() => null);
      if (!isOpen) return;
      if (!res?.ok) return setRead((before) => ({ ...before, failed: true }));
      setRead({ activity: (await res.json()) as Activity, failed: false, now: Date.now() });
    }
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      isOpen = false;
      clearInterval(timer);
    };
  }, []);
  return read;
}

// The whole client state, so a chat starting or ending shows at once
function useClientState(store: Store) {
  const snapshot = () => store.get();
  return useSyncExternalStore((fn) => store.subscribe("threads", fn), snapshot, snapshot);
}

export function ActivityPage() {
  const store = useStore();
  const pool = usePool(store);
  const state = useClientState(store);
  const { activity, failed, now } = useActivity();
  return (
    <div className="activity">
      <h1>Activity</h1>
      {failed && <p className="activity-error">Can't read the machine's numbers from desk right now.</p>}
      <NowSection pool={pool} machine={activity?.machine ?? null} />
      <ChatsSection rows={chatRows(state, activity)} activity={activity} />
      <HourSection hour={activity?.hour ?? null} now={now} />
      <UsageSection lines={usageLines(state, activity)} />
      <ServicesSection rows={serviceRows(state, activity, now)} />
      <RateLimitsSection activity={activity} />
      <MemorySection store={store} />
    </div>
  );
}
