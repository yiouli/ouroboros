// One case's folder in the hosted environment's `ob` service, as hosted/run.mjs reads it: /work/<id>/status.json,
// which the runner polls, and /work/<id>/out.tgz, the case's out/ folder with its result.json, which it copies out.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/** Empties /work/<id> and gives the case's status, log and finish, with the folders it names made. */
export function hostedCase(id, dirs = []) {
  const work = `/work/${id}`, out = join(work, "out");
  rmSync(work, { recursive: true, force: true });
  for (const d of [out, ...dirs.map((d) => join(work, d))]) mkdirSync(d, { recursive: true });
  const started = Date.now();
  const status = (o) => writeFileSync(join(work, "status.json"), JSON.stringify({ id, at: new Date().toISOString(), minutes: (Date.now() - started) / 60000, ...o }) + "\n");
  const log = (m) => { const line = `[${new Date().toISOString().slice(11, 19)}] ${id}: ${m}`; console.log(line); writeFileSync(join(out, "runner.log"), line + "\n", { flag: "a" }); };
  /** Writes result.json, packs out/ into out.tgz, and marks the case finished. */
  const finish = (result) => {
    writeFileSync(join(out, "result.json"), JSON.stringify(result, null, 1) + "\n");
    spawnSync("tar", ["-czf", join(work, "out.tgz"), "-C", work, "out"]);
    status({ phase: "finished", status: result.status });
  };
  return { work, out, status, log, finish };
}

/**
 * Copies ob's state folder into the results, less the checkouts of the project in it: /ob:hello's own
 * (`<repo>/hello/<nonce>/repo`), which run to gigabytes with their installed packages, and the worktrees builds make.
 * The records folder is a worktree too, and stays.
 */
export function copyState(state, to) {
  cpSync(state, to, { recursive: true, filter: (src) => !/\/hello\/[^/]+\/repo$/.test(src) && (basename(src) === "records" || !existsSync(join(src, ".git"))) });
}
