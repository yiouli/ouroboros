// Every test file gets a scratch folder of its own, and loses it when the file ends. Vitest runs
// this before the file is imported, so a helper's `mkdtempSync(join(tmpdir(), ...))`, at the top of
// a file or inside a test, and every git, gh or engine process a test starts, write under it. The
// tests never removed what they created, and their folders once filled 15G of a shared disk.
import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const outer = tmpdir();
const own = mkdtempSync(join(outer, "ob-engine-test-"));
process.env.TMPDIR = own;

/** Gives the owner back write on every folder under `dir`, so a test that took it away can't keep its files. */
function unlock(dir: string): void {
  try { chmodSync(dir, 0o755); } catch { return; }
  for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) unlock(join(dir, entry.name));
}

afterAll(() => {
  process.env.TMPDIR = outer;
  try {
    rmSync(own, { recursive: true, force: true });
  } catch {
    unlock(own);
    rmSync(own, { recursive: true, force: true });
  }
});
