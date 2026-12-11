// SSR page: fetches the API through the same URL the browser uses (design §9.2, risk 2 on musl).
import { createServer } from "node:http";

const api = process.env.API_URL;
createServer(async (req, res) => {
  if (req.url === "/healthz") return res.end("ok");
  if (req.url === "/whoami") {
    // Reads the cookie the API set for the env's domain (risk 1: cookies across subdomains).
    const cookie = /(?:^|; )hello_session=([^;]*)/.exec(req.headers.cookie ?? "")?.[1] ?? "";
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ cookie }));
  }
  let ssr;
  try {
    const r = await fetch(`${api}/api/hello`);
    ssr = `${r.status} ${await r.text()}`;
  } catch (err) {
    ssr = `ssr fetch failed: ${err.message}`;
  }
  res.setHeader("content-type", "text/html");
  res.end(`<!doctype html><title>hello</title><h1>hello-stack</h1>
<p id="ssr">${ssr.replace(/</g, "&lt;")}</p><p id="built">${process.env.BUILT_API_URL}</p>
<p id="client">…</p>
<button id="greet">Greet</button> <span id="greeted"></span>
<script>
const api = ${JSON.stringify(api)};
fetch(api + "/api/hello", { credentials: "include" }).then(r => r.text()).then(t => document.getElementById("client").textContent = t);
// text/plain keeps the cross-origin POST a simple request (no preflight).
document.getElementById("greet").onclick = () => fetch(api + "/api/greet", { method: "POST", credentials: "include", headers: { "content-type": "text/plain" }, body: "{}" })
  .then(r => r.json()).then(j => document.getElementById("greeted").textContent = j.greeted);
</script>`);
}).listen(3000);
