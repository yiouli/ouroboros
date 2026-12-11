// API on glibc. Talks to Postgres with psql to stay dependency-free.
import { execFile } from "node:child_process";
import { createServer } from "node:http";

const web = process.env.WEB_URL;
const domain = process.env.ENV_DOMAIN;
// SQL goes in on stdin: psql interpolates :'vars' there, but not in -c.
const psql = (sql, args = []) => new Promise((resolve, reject) => {
  const child = execFile("psql", ["-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", ...args, "-f", "-"], (err, out, errOut) => (err ? reject(new Error(errOut)) : resolve(out.trim())));
  child.stdin.end(sql);
});

createServer(async (req, res) => {
  const cors = { "access-control-allow-origin": web, "access-control-allow-credentials": "true", "content-type": "application/json" };
  if (req.url === "/healthz") return res.end("ok");
  if (req.url === "/api/hello") {
    return res.writeHead(200, cors).end(JSON.stringify({ hello: "from api", host: req.headers.host }));
  }
  if (req.url === "/api/login") {
    // Domain=<slug>.localhost so web.<slug>.localhost sees it too.
    res.writeHead(200, { ...cors, "set-cookie": `hello_session=s3cret; Path=/; Domain=${domain}; SameSite=Lax` });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (req.url === "/api/ping-web") {
    // Server-side call to the browser URL from a glibc container (risk 2).
    try {
      const r = await fetch(`${web}/healthz`);
      return res.writeHead(200, cors).end(JSON.stringify({ web: r.status }));
    } catch (err) {
      return res.writeHead(502, cors).end(JSON.stringify({ error: err.message }));
    }
  }
  if (req.url === "/api/test-users" && req.method === "POST") {
    // The app's own test sign-in: a fresh user, signed in by the session cookie it sets.
    const persona = /^[a-z-]{1,32}$/.test(req.headers["x-persona"] ?? "") ? req.headers["x-persona"] : "user";
    const session = `${persona}-${Math.random().toString(36).slice(2, 8)}`;
    res.writeHead(201, { ...cors, "set-cookie": `hello_session=${session}; Path=/; Domain=${domain}; SameSite=Lax` });
    return res.end(JSON.stringify({ session }));
  }
  if (req.url === "/api/greet" && req.method === "POST") {
    let body = "";
    for await (const c of req) body += c;
    // Without a name, greet as the signed-in user (the session cookie).
    const session = /(?:^|; )hello_session=([^;]*)/.exec(req.headers.cookie ?? "")?.[1];
    const name = String(JSON.parse(body || "{}").name ?? session ?? "anon").slice(0, 64);
    await psql("insert into greetings (name) values (:'name')", ["-v", `name=${name}`]);
    return res.writeHead(201, cors).end(JSON.stringify({ greeted: name }));
  }
  res.writeHead(404, cors).end("{}");
}).listen(3003);
