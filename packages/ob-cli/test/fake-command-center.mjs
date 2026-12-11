// The command center's queue routes (command-center/src/server/hono/routes/queueRoutes.ts) as ob's tests need
// them, in a process of its own so an ob call that blocks its own process still gets answers: requests in
// arrival order, the first holds, a request whose process has exited leaves the line. Prints its port.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const queue = [];
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const sweep = () => { for (let i = queue.length - 1; i >= 0; i--) if (!alive(queue[i].pid)) queue.splice(i, 1); };
const holderOf = ({ id: _id, ...rest }) => rest;
const answer = (id) => {
  sweep();
  const at = queue.findIndex((r) => r.id === id);
  if (at < 0) return { id, state: "gone" };
  if (at === 0) return { id, state: "granted" };
  return { id, state: "waiting", ahead: at, holder: holderOf(queue[0]) };
};

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", async () => {
    const url = new URL(req.url, "http://x");
    const send = (o) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(o)); };
    const id = url.pathname.match(/^\/api\/queue\/requests\/([^/]+)$/)?.[1];
    if (req.method === "GET" && url.pathname === "/api/queue") {
      sweep();
      return send({ holder: queue[0] ? holderOf(queue[0]) : null, waiting: queue.slice(1).map(holderOf) });
    }
    if (req.method === "POST" && url.pathname === "/api/queue/requests") {
      const ask = JSON.parse(body);
      const entry = { pid: ask.pid, label: ask.label, repo: ask.repo, session: ask.session ?? null, id: randomUUID(), at: ask.at ?? new Date().toISOString() };
      queue.push(entry);
      return send(answer(entry.id));
    }
    if (req.method === "GET" && id) {
      const end = Date.now() + Number(url.searchParams.get("wait") ?? 0) * 1000;
      while (answer(id).state === "waiting" && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
      return send(answer(id));
    }
    if (req.method === "DELETE" && id) {
      const at = queue.findIndex((r) => r.id === id);
      if (at >= 0) queue.splice(at, 1);
      return send({ released: true });
    }
    res.statusCode = 404;
    res.end();
  });
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
