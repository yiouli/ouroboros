// The change an agent left for one case, as the checks and the grader judge it. Branches that conflict are versions of one
// answer or work it put off, so one is judged: what it left checked out, or else the largest. The mode's own planning files
// (own_files in modes.json) are left out.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MODES = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../modes.json"), "utf8"));

/** The patch (bytes as latin1) of one case in a run folder named <mode>-... */
export function changeOf(run, id) {
  const dir = join(run, id), tips = join(dir, "tips"), checkout = join(tips, "checkout.patch");
  let patch = readFileSync(join(dir, "changes.patch"), "latin1");
  if (patch.startsWith("# tip ")) {
    const largest = () => readdirSync(tips).map((f) => join(tips, f)).sort((a, b) => statSync(b).size - statSync(a).size)[0];
    patch = readFileSync(existsSync(checkout) ? checkout : largest(), "latin1");
  }
  const own = MODES[Object.keys(MODES).find((m) => basename(resolve(run)).startsWith(`${m}-`))]?.own_files ?? [];
  return patch.split(/^(?=diff --git )/m).filter((part) => !own.some((p) => part.startsWith(`diff --git a/${p}`))).join("");
}
