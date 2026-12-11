// Small HTTP helpers the services share, so the stack needs no npm packages.
import type { IncomingMessage } from "node:http";

export async function body(req: IncomingMessage): Promise<string> {
  let s = "";
  for await (const c of req) s += c;
  return s;
}

/** fetch against a URL that may carry user:password, as the RabbitMQ management URL does. */
export function authFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const u = new URL(url);
  const headers = new Headers(init.headers);
  if (u.username) headers.set("authorization", `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64")}`);
  u.username = "";
  u.password = "";
  return fetch(u, { ...init, headers });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
