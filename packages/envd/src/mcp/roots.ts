/**
 * The session's directory on the shared MCP endpoint (design section 5.1): the first `file://` root
 * the client names, asked for after it initializes and again whenever its roots change.
 */
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { RootsListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath } from "node:url";

export const NO_ROOTS = "this MCP client names no working directory (roots); pass `worktree` or `env` explicitly";

/**
 * Tracks one session's directory. The client is asked during a tool call, on that call's own
 * response stream (a server request sent before the client opens its event stream would be lost),
 * and the answer is kept until the client says its roots changed. `dir()` waits up to `waitMs`.
 */
export function sessionRoots(server: Server, waitMs = 5_000): { dir(relatedRequestId?: string | number): Promise<string> } {
  let current: Promise<string> | undefined;
  const ask = (relatedRequestId?: string | number): Promise<string> => {
    if (!server.getClientCapabilities()?.roots) return Promise.reject(new Error(NO_ROOTS));
    return server.listRoots(undefined, relatedRequestId === undefined ? {} : { relatedRequestId, timeout: waitMs }).then(({ roots }) => {
      const root = roots.find((r) => r.uri.startsWith("file://"));
      if (!root) throw new Error(NO_ROOTS);
      return fileURLToPath(root.uri);
    });
  };
  server.setNotificationHandler(RootsListChangedNotificationSchema, async () => { current = undefined; });
  return {
    dir(relatedRequestId) {
      const asked = (current ??= ask(relatedRequestId));
      asked.catch(() => { if (current === asked) current = undefined; });
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<string>((_, reject) => { timer = setTimeout(() => reject(new Error(NO_ROOTS)), waitMs); });
      return Promise.race([asked, timeout]).finally(() => clearTimeout(timer));
    },
  };
}
