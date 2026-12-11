// The jobs queue on RabbitMQ, through its management HTTP API.
import { authFetch, sleep } from "../../../packages/shared/src/http.ts";

const base = () => process.env.RABBITMQ_URL ?? "http://guest:guest@localhost:15672";
export const QUEUE = "jobs";

export async function ensureQueue(): Promise<void> {
  for (let i = 0; ; i++) {
    const r = await authFetch(`${base()}/api/queues/%2F/${QUEUE}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ durable: true }) }).catch(() => undefined);
    if (r && r.status < 300) return;
    if (i >= 60) throw new Error(`can't declare queue ${QUEUE}: ${r ? r.status : "unreachable"}`);
    await sleep(1000);
  }
}

export async function publish(message: unknown): Promise<void> {
  const r = await authFetch(`${base()}/api/exchanges/%2F/amq.default/publish`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ properties: {}, routing_key: QUEUE, payload: JSON.stringify(message), payload_encoding: "string" }),
  });
  const routed = r.ok && ((await r.json()) as { routed?: boolean }).routed;
  if (!routed) throw new Error(`publish to ${QUEUE} failed: ${r.status}`);
}

export async function take(): Promise<unknown[]> {
  const r = await authFetch(`${base()}/api/queues/%2F/${QUEUE}/get`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ count: 10, ackmode: "ack_requeue_false", encoding: "auto" }),
  });
  if (!r.ok) throw new Error(`get from ${QUEUE} failed: ${r.status}`);
  return ((await r.json()) as { payload: string }[]).map((m) => JSON.parse(m.payload));
}
