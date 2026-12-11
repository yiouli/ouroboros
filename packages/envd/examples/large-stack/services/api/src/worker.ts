// The worker: takes jobs off RabbitMQ, indexes them in OpenSearch and marks them done in Postgres.
import { sleep } from "../../../packages/shared/src/http.ts";
import { log, started } from "../../../packages/shared/src/log.ts";
import { psql } from "./db.ts";
import { ensureQueue, take } from "./queue.ts";

await ensureQueue();
started("worker");
for (;;) {
  try {
    const jobs = (await take()) as { id?: number; text: string }[];
    for (const j of jobs) {
      const doc = j.id ? `/jobs/_doc/${j.id}` : "/jobs/_doc";
      const r = await fetch(`${process.env.OPENSEARCH_URL}${doc}?refresh=true`, {
        method: j.id ? "PUT" : "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: j.text, at: new Date().toISOString() }),
      });
      if (!r.ok) throw new Error(`index ${doc}: ${r.status}`);
      if (j.id) await psql("update jobs set state = 'done' where id = :'id'", { id: String(j.id) });
    }
    if (!jobs.length) await sleep(1000);
  } catch (err) {
    log("worker", (err as Error).message);
    await sleep(2000);
  }
}
