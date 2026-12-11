/* oxlint-disable no-restricted-imports */
/* Exception: the admin token is a file in the state folder, written before any Effect service reads it. */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { statePaths } from "@pixie/command-center-relay";

/**
 * Writes a new admin token to `<state dir>/admin.token`, readable by the operator's user only, and
 * returns it. `setup project` sends it to `/api/chat/projects` (design §7.1); a new one at each start
 * means a token copied from an earlier run stops working.
 */
export const writeAdminToken = (stateDir: string): string => {
  const token = randomBytes(32).toString("hex");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = statePaths(stateDir).adminToken;
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  // The mode applies only when the file is created; an older file keeps its own otherwise.
  chmodSync(file, 0o600);
  return token;
};
