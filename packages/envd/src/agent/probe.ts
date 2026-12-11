import { request } from "node:http";
import type { Probe } from "./executor.js";

/**
 * GETs a route URL through the gateway: connects to 127.0.0.1 on the URL's port and sends the URL's
 * host as the Host header, so `*.localhost` names never need a resolver.
 */
export const gatewayProbe: Probe = (url, signal) =>
  new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = request({ host: "127.0.0.1", port: Number(u.port || 80), path: `${u.pathname}${u.search}`, method: "GET",
      headers: { host: u.host }, signal, timeout: 10_000 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("timeout", () => req.destroy(new Error("probe timed out")));
    req.on("error", reject);
    req.end();
  });
