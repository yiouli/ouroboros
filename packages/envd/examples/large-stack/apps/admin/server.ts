// The admin app: shows the jobs pipeline's counts, read from the API on each request.
import { createServer } from "node:http";
import { started } from "../../packages/shared/src/log.ts";

const api = process.env.API_URL ?? "http://localhost:4103";

createServer(async (req, res) => {
  if (req.url === "/healthz") return res.end("ok");
  const stats = await fetch(`${api}/api/stats`).then((r) => r.text(), (err: Error) => `unreachable: ${err.message}`);
  res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>large-stack admin</title><pre id="stats">${stats.replace(/</g, "&lt;")}</pre>`);
}).listen(3001, () => started("admin"));
