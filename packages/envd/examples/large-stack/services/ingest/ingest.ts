// Ingest: writes a heartbeat event to ClickHouse every 10 seconds.
import { sleep } from "../../packages/shared/src/http.ts";
import { log, started } from "../../packages/shared/src/log.ts";

const ch = process.env.CLICKHOUSE_URL ?? "http://localhost:8123";
const query = async (q: string) => {
  const r = await fetch(`${ch}/?query=${encodeURIComponent(q)}`, { method: "POST" });
  if (!r.ok) throw new Error(`clickhouse: ${r.status} ${(await r.text()).slice(0, 200)}`);
};

await query("create table if not exists events (at DateTime, kind String) engine = MergeTree order by at");
started("ingest");
for (;;) {
  await query("insert into events values (now(), 'heartbeat')").catch((err) => log("ingest", (err as Error).message));
  await sleep(10_000);
}
