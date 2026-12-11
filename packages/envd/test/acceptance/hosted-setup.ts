/**
 * The hosted checks' global setup (checks 7 to 13): a work directory for the session they share, and a teardown in
 * vitest's main process that removes everything the session made in both accounts, whether the checks passed, failed
 * or their worker died. It then lists what is left: every instance not terminated, in any state, and every volume.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HOSTED, teardown } from "./hosted.js";

export default async function setup(): Promise<(() => Promise<void>) | void> {
  if (!HOSTED) return;
  mkdirSync(join(homedir(), ".pt"), { recursive: true });
  const work = process.env.PIXIE_ACC_HOSTED_WORK ?? mkdtempSync(join(homedir(), ".pt", "pixie-acc-hosted-"));
  process.env.PIXIE_ACC_HOSTED_WORK = work;
  console.log(`[hosted] session work directory ${work}`);
  let done = false;
  const down = async () => {
    if (done) return;
    done = true;
    const { errors, left } = await teardown(work);
    console.log(`[hosted] teardown: ${errors.length ? `errors:\n  ${errors.join("\n  ")}` : "no errors"}\n[hosted] left in the accounts: ${JSON.stringify(left)}`);
  };
  // A run stopped from the terminal tears down too.
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(sig, () => void down().finally(() => process.exit(130)));
  return down;
}
