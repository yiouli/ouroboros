// The scheduler: queues a heartbeat job every minute.
import { sleep } from "../../../packages/shared/src/http.ts";
import { log, started } from "../../../packages/shared/src/log.ts";
import { ensureQueue, publish } from "./queue.ts";

await ensureQueue();
started("scheduler");
for (;;) {
  await publish({ text: `tick ${new Date().toISOString()}` }).catch((err) => log("scheduler", (err as Error).message));
  await sleep(60_000);
}
