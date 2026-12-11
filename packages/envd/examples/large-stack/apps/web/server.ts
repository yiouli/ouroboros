// The web app: renders the API's version during server rendering, fetched from API_URL, which is the
// same URL the browser uses (ENV_URL_api); the page then asks the API who is signed in.
import { createServer } from "node:http";
import { started } from "../../packages/shared/src/log.ts";

const api = process.env.API_URL ?? "http://localhost:4103";
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

createServer(async (req, res) => {
  if (req.url === "/healthz") return res.end("ok");
  let version: string;
  try {
    const r = await fetch(`${api}/api/version`);
    version = r.ok ? await r.text() : `api answered ${r.status}`;
  } catch (err) {
    version = `api unreachable: ${(err as Error).message}`;
  }
  res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>large-stack</title>
<h1>large-stack</h1>
<p>Version: <span id="version">${esc(version)}</span></p>
<p>Signed in as: <span id="me">…</span></p>
<script>
fetch(${JSON.stringify(`${api}/api/me`)}, { credentials: "include" })
  .then((r) => (r.ok ? r.text() : "nobody")).then((t) => (document.getElementById("me").textContent = t));
</script>`);
}).listen(3000, () => started("web"));
