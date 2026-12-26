// The change an agent left for one case, as the checks and the grader judge it: conflicting branches merged, and the
// mode's own planning files (own_files in modes.json) left out.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeTips } from "./merge-tips.mjs";

const MODES = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../modes.json"), "utf8"));

/** The patch (bytes as latin1) of case `c` in a run folder named <mode>-...; the merge is kept as merged.patch. */
export function changeOf(run, c) {
  const dir = join(run, c.id), merged = join(dir, "merged.patch"), name = basename(resolve(run));
  let patch = readFileSync(join(dir, "changes.patch"), "latin1");
  if (patch.startsWith("# tip ")) {
    if (!existsSync(merged)) {
      const tmp = mkdtempSync(join(tmpdir(), "bb-merge-"));
      try { writeFileSync(merged, mergeTips(join(dir, "repo.bundle"), `https://github.com/${c.repo}.git`, c.base_sha, tmp)); } finally { rmSync(tmp, { recursive: true, force: true }); }
    }
    patch = readFileSync(merged, "latin1");
  }
  const own = MODES[Object.keys(MODES).find((m) => name.startsWith(`${m}-`))]?.own_files ?? [];
  return patch.split(/^(?=diff --git )/m).filter((part) => !own.some((p) => part.startsWith(`diff --git a/${p}`))).join("");
}
