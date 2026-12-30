// Serves the built UI and answers its API for one application, whose health message the checks set.
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf" };
const REV = "0123456789abcdef0123456789abcdef01234567", at = "2026-12-01T10:00:00Z";

const app = (message) => ({
  apiVersion: "argoproj.io/v1alpha1", kind: "Application",
  metadata: { name: "demo", namespace: "argocd", uid: "u1", resourceVersion: "1", creationTimestamp: at },
  spec: { project: "default", source: { repoURL: "https://git.example.com/demo.git", path: "app", targetRevision: "HEAD" }, destination: { server: "https://kubernetes.default.svc", namespace: "demo" } },
  status: {
    health: { status: "Unknown", ...(message ? { message } : {}) },
    sync: { status: "Synced", revision: REV, comparedTo: { source: { repoURL: "https://git.example.com/demo.git", path: "app", targetRevision: "HEAD" }, destination: { server: "https://kubernetes.default.svc", namespace: "demo" } } },
    operationState: { phase: "Succeeded", message: "successfully synced (all tasks run)", startedAt: at, finishedAt: at, operation: { sync: { revision: REV } }, syncResult: { revision: REV, source: { repoURL: "https://git.example.com/demo.git", path: "app", targetRevision: "HEAD" }, resources: [] } },
    resources: [], summary: {}, reconciledAt: at, sourceType: "Directory",
    history: [{ id: 0, revision: REV, deployedAt: at, source: { repoURL: "https://git.example.com/demo.git", path: "app", targetRevision: "HEAD" } }],
  },
});

const answer = (path, message) => {
  if (path === "/api/v1/settings") return { url: "http://127.0.0.1", appLabelKey: "app.kubernetes.io/instance", help: {}, plugins: [], googleAnalytics: {}, userLoginsDisabled: false, controllerNamespace: "argocd", resourceOverrides: {}, uiBannerContent: "" };
  if (path === "/api/v1/session/userinfo") return { loggedIn: true, username: "admin", iss: "argocd" };
  if (path === "/api/version") return { Version: "v3.7.0" };
  if (path === "/api/v1/applications/demo") return app(message);
  if (path.endsWith("/resource-tree")) return { nodes: [], orphanedNodes: [], hosts: [] };
  if (path.endsWith("/metadata")) return { author: "A Person <a@example.com>", date: at, message: "Add the demo application to the staging cluster", tags: [] };
  if (path.endsWith("/syncwindows")) return { canSync: true, activeWindows: [], assignedWindows: [] };
  if (path.startsWith("/api/v1/account/can-i")) return { value: "yes" };
  return { items: [] };
};

/** Starts the server. Resolves with its address and a setter for the health message. */
export function serve(dist) {
  let message = "";
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    // A watch stays open and says nothing, as one does while the application does not change.
    if (path.startsWith("/api/v1/stream/")) { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(":\n\n"); return; }
    if (path.startsWith("/api/")) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(answer(path, message))); return; }
    let file = join(dist, path);
    if (!existsSync(file) || !statSync(file).isFile()) file = extname(path) ? null : join(dist, "index.html");
    if (!file) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }); res.end(readFileSync(file));
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done({ url: `http://127.0.0.1:${server.address().port}`, say: (m) => { message = m; }, close: () => server.close() })));
}
