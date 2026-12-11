/* oxlint-disable no-restricted-imports */
/* Exception: the build stamp is a file the build writes beside the server bundle. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/**
 * A build's stamp (design §7.3): a checkout build's commit and time, as `scripts/build.sh` writes them,
 * or the plugin bundle's `version` alone, as `scripts/bundle.mjs` writes it.
 */
export type BuildInfo = { version?: string; commit: string | null; built_at: string | null };

const checkoutStamp = z.object({
  version: z.string().optional(),
  commit: z.string().nullable(),
  built_at: z.string(),
});
const bundleStamp = z.object({ version: z.string() });

/** The build stamp in `dir`, or null when it is missing or invalid, as in development. */
export const readBuildInfo = (dir: string): BuildInfo | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, "build-info.json"), "utf8"));
  } catch {
    return null;
  }
  const checkout = checkoutStamp.safeParse(raw);
  if (checkout.success) {
    const { version, commit, built_at } = checkout.data;
    return version === undefined ? { commit, built_at } : { version, commit, built_at };
  }
  const bundle = bundleStamp.safeParse(raw);
  return bundle.success ? { version: bundle.data.version, commit: null, built_at: null } : null;
};
