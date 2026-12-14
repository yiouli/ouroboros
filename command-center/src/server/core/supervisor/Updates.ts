/* oxlint-disable no-restricted-imports */
/* Exception: like the rest of the supervisor, ob's updates read the plugin's files outside any Effect fiber. */
import { readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { runOb } from "./Snapshot.ts";

/** ob's updates as the supervisor agent's tools reach them (ob-records docs/supervisor/updates-from-supervisor.md). */
export type Updates = {
  /** `ob services status --json`, as ob prints it. */
  check: () => Promise<string>;
  /** Starts `ob services update --now [--force]` outside the command center, and returns at once. */
  start: (force: boolean) => Promise<{ started: boolean; message?: string }>;
  /** The sessions mid-turn, which the command center's restart would end. */
  busy: () => { sessionId: string; dir: string }[];
};

/**
 * The plugin folder the command center's running install was copied from, as its offer recorded
 * it; ob takes the plugin's id from it.
 */
const pluginFolder = (stateDir: string): string => {
  const install = join(stateDir, "install");
  const current = basename(realpathSync(join(install, "current")));
  const offers = z
    .array(z.object({ version: z.string(), plugin_folder: z.string() }))
    .parse(JSON.parse(readFileSync(join(install, "offers.json"), "utf8")));
  const folder = offers.find((o) => o.version === current)?.plugin_folder;
  if (folder === undefined)
    throw new Error(`the command center's install ${current} came from no plugin it recorded`);
  return folder;
};

export const obUpdates = (o: {
  ob: () => string;
  stateDir: string;
  env: NodeJS.ProcessEnv;
  busy: () => { sessionId: string; dir: string }[];
}): Updates => ({
  check: () =>
    runOb(
      o.ob(),
      ["services", "status", "--plugin", pluginFolder(o.stateDir), "--json"],
      o.stateDir,
      o.env,
    ),
  start: async (force) => {
    const args = ["services", "start", "--now", ...(force ? ["--force"] : [])];
    const out = await runOb(
      o.ob(),
      [...args, "--plugin", pluginFolder(o.stateDir), "--json"],
      o.stateDir,
      o.env,
    );
    return z
      .object({ started: z.boolean(), message: z.string().optional() })
      .parse(JSON.parse(out));
  },
  busy: o.busy,
});
