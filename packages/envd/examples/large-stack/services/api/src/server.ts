// The API: version, presigned uploads, test sessions, and jobs that flow through RabbitMQ to the
// worker, OpenSearch and Postgres.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { body } from "../../../packages/shared/src/http.ts";
import { log, started } from "../../../packages/shared/src/log.ts";
import { psql } from "./db.ts";
import { presign } from "./presign.ts";
import { ensureQueue, publish } from "./queue.ts";
import { VERSION } from "./version.ts";

const env = process.env;
const bucket = env.UPLOAD_BUCKET ?? "uploads";
// The test configuration turns on POST /api/test/session (design §15 inputs, the large stack).
const testSessions = env.TEST_SESSIONS === "1";
const cookieDomain = env.ENV_DOMAIN ? `; Domain=${env.ENV_DOMAIN}` : "";
// The session cookie is the session id and its HMAC under SESSION_SIGNING_KEY, the stack's one secret.
const signingKey = env.SESSION_SIGNING_KEY ?? "";
const mac = (sid: string) => createHmac("sha256", signingKey).update(sid).digest("hex").slice(0, 32);
const sealed = (sid: string) => `${sid}.${mac(sid)}`;
function sessionOf(cookie = ""): string | undefined {
  const m = /(?:^|; )sid=([0-9a-f]{32})\.([0-9a-f]{32})(?:;|$)/.exec(cookie);
  return m && timingSafeEqual(Buffer.from(m[2]!), Buffer.from(mac(m[1]!))) ? m[1] : undefined;
}

const s3Url = (endpoint: string, key: string) => `${endpoint.replace(/\/$/, "")}/${bucket}/${key}`;
const sign = (method: "GET" | "PUT", key: string) => presign({
  method, url: s3Url(env.FILES_URL ?? "http://localhost:4566", key), region: "us-east-1",
  accessKeyId: "test", secretAccessKey: "test", expiresSeconds: 900, now: new Date(),
});

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://api");
  const cors = { "access-control-allow-origin": env.WEB_URL ?? "*", "access-control-allow-credentials": "true", vary: "origin" };
  const json = (status: number, v: unknown, headers: Record<string, string> = {}) =>
    res.writeHead(status, { ...cors, "content-type": "application/json", ...headers }).end(JSON.stringify(v));
  try {
    if (url.pathname === "/healthz") return res.end("ok");
    if (url.pathname === "/api/version") return res.writeHead(200, { ...cors, "content-type": "text/plain" }).end(VERSION);
    const upload = /^\/api\/files\/([\w.-]{1,128})\/upload-url$/.exec(url.pathname);
    if (upload && req.method === "POST") return json(200, { url: sign("PUT", upload[1]!), getUrl: sign("GET", upload[1]!) });
    if (url.pathname === "/api/test/session" && req.method === "POST") {
      if (!testSessions) return json(404, { error: "test sessions are off" });
      if (!signingKey) return json(503, { error: "SESSION_SIGNING_KEY is not set" });
      const sid = randomBytes(16).toString("hex");
      await psql("insert into sessions (id, user_name) values (:'sid', 'admin')", { sid });
      return json(200, { user: "admin" }, { "set-cookie": `sid=${sealed(sid)}; Path=/; HttpOnly; SameSite=Lax${cookieDomain}` });
    }
    if (url.pathname === "/api/me") {
      const sid = sessionOf(req.headers.cookie);
      const user = sid ? await psql("select user_name from sessions where id = :'sid'", { sid }) : "";
      if (!user) return res.writeHead(401, { ...cors, "content-type": "text/plain" }).end("signed out");
      return res.writeHead(200, { ...cors, "content-type": "text/plain" }).end(user);
    }
    if (url.pathname === "/api/jobs" && req.method === "POST") {
      const text = String(JSON.parse((await body(req)) || "{}").text ?? "").slice(0, 200);
      const id = await psql("insert into jobs (text, state) values (:'text', 'queued') returning id", { text });
      await publish({ id: Number(id), text });
      return json(202, { id: Number(id) });
    }
    const job = /^\/api\/jobs\/(\d+)$/.exec(url.pathname);
    if (job) {
      const state = await psql("select state from jobs where id = :'id'", { id: job[1]! });
      return state ? json(200, { id: Number(job[1]), state }) : json(404, {});
    }
    if (url.pathname === "/api/search") {
      const r = await fetch(`${env.OPENSEARCH_URL}/jobs/_search?q=${encodeURIComponent(`text:${url.searchParams.get("q") ?? "*"}`)}`);
      const hits = r.ok ? ((await r.json()) as { hits: { hits: { _id: string }[] } }).hits.hits.map((h) => h._id) : [];
      return json(200, { hits });
    }
    if (url.pathname === "/api/stats") {
      const r = await fetch(`${env.CLICKHOUSE_URL}/?query=${encodeURIComponent("select count() from events")}`);
      return json(200, { events: r.ok ? Number((await r.text()).trim()) : null });
    }
    json(404, {});
  } catch (err) {
    log("api", `${req.method} ${url.pathname}: ${(err as Error).message}`);
    json(500, { error: (err as Error).message });
  }
}).listen(3003, async () => {
  await ensureQueue();
  started("api", `version="${VERSION}"`);
});
