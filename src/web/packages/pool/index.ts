// What the pool shows: the meter, and each chat's cores (docs/spec/pool.md,
// "What you see"). It only reads the pool.state frame; turned off, desk
// keeps sampling and the machine's strain stays on the server.
import { definePackage } from "../../slots.tsx";
import { CoresHeader, CoresMark } from "./cores.tsx";
import { PoolMeter } from "./meter.tsx";
import { PoolNotice } from "./notice.tsx";

export const pool = definePackage({
  id: "pool",
  slots: {
    status: [{ render: PoolMeter }, { render: PoolNotice }],
    "thread.mark": { render: CoresMark },
    "chat.header": { render: CoresHeader },
  },
});
