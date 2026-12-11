import type { PermissionMode } from "../models/streamMessage.ts";

export const getPermissionModeFallback = (permissionMode: PermissionMode) => {
  if (permissionMode === "bypassPermissions") {
    return "allow";
  }
  if (permissionMode === "dontAsk" || permissionMode === "plan") {
    return "deny";
  }
  return "prompt";
};
