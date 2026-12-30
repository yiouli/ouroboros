// A case's saved ob setup, profiles/<case id>/: setup.patch, every file /ob:hello wrote as one patch on the case's
// base, and setup.json, how it was made and whether it was proven. A patch and not a folder of files, so that Claude
// Code working in this repository never loads another project's skills.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROFILES = join(dirname(fileURLToPath(import.meta.url)), "../profiles");
const OB = join(dirname(fileURLToPath(import.meta.url)), "../../../../plugins/ouroboros/bin/ob");
export const profileDir = (id) => join(PROFILES, id);

/** Commits a case's saved setup on top of repo's checkout. Returns the files it holds. */
export function applyProfile(id, repo) {
  const patch = join(profileDir(id), "setup.patch");
  if (!existsSync(patch)) throw new Error(`${id} has no saved ob setup: make one with node tests/ouroboros/build-bench/setup-profiles.mjs --case ${id}`);
  return applyPatch(patch, repo);
}

export function applyPatch(patch, repo) {
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 << 20 }).trim();
  git("apply", "--index", "--whitespace=nowarn", patch);
  git("commit", "-q", "--no-verify", "-m", "Set ob up for this project");
  return git("diff", "--name-only", "HEAD~1", "HEAD").split("\n");
}

const NO_RUN = "the setup recorded no launch and driver for it";
/**
 * A proof's result, with the units that have nothing to run told from those whose launch is missing: /ob:hello asks what
 * to set up for each unit, and offers no Run for a library, or no menu when checks are all there is. Such a unit doesn't
 * count against the setup, unless no other runs either. stream: the setup session's stream-json.
 */
export function judged(setup, stream) {
  const menus = stream.split("\n").filter((l) => l.includes("AskUserQuestion")).flatMap((l) => { try { return JSON.parse(l).message.content; } catch { return []; } })
    .flatMap((b) => (b.name === "AskUserQuestion" ? b.input.questions ?? [] : [])).filter((q) => q.options?.some((o) => o.label === "Checks"));
  const units = Object.fromEntries(Object.entries(setup.units).map(([name, u]) => {
    const mine = menus.filter((q) => q.question.endsWith(` ${name}?`));
    const nothing = u.why === NO_RUN && menus.length > 0 && !mine.some((q) => q.options.some((o) => o.label === "Run"));
    return [name, nothing ? { nothing_to_run: true, proven: false, steps: [] } : u];
  }));
  return { ...setup, units, proven: Object.values(units).some((u) => u.proven) && Object.values(units).every((u) => u.proven || u.nothing_to_run) };
}

const tail = (s, n = 3000) => (s.length > n ? `...${s.slice(-n)}` : s);

/** One shell command in the checkout, stopped after minutes. Resolves with { command, code, minutes, output }. */
function sh(command, { cwd, env, minutes }) {
  return new Promise((resolve) => {
    const at = Date.now(), p = spawn("bash", ["-c", command], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", late = false;
    for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (output = (output + d).slice(-200_000)));
    const timer = setTimeout(() => { late = true; try { process.kill(-p.pid, "SIGKILL"); } catch {} }, minutes * 60_000);
    p.on("close", (code) => { clearTimeout(timer); resolve({ command, code: late ? `stopped after ${minutes} min` : code, minutes: +((Date.now() - at) / 60_000).toFixed(1), output: tail(output) }); });
  });
}

/**
 * Proves a saved setup with no model: in checkout, a clean one at the base with only the setup's files on it, each
 * unit is launched with its profile's own commands and its run driver must exit 0. A unit the setup left without a run
 * driver is not proven, with that as the reason. Resolves with { proven, units: { <unit>: { proven, why, steps } } }.
 */
export async function prove({ checkout, env, log }) {
  const ob = (...a) => { const r = spawnSync(process.execPath, [OB, ...a], { cwd: checkout, env, encoding: "utf8" }); if (r.status) throw new Error(`ob ${a.join(" ")}: ${r.stderr || r.stdout}`); return JSON.parse(r.stdout); };
  const units = {};
  let listed;
  try { listed = ob("part", "list", "--json"); } catch (e) { return { proven: false, why: String(e.message).slice(0, 500), units }; }
  for (const { name, paths } of listed) {
    const steps = [], unit = (units[name] = { proven: false, steps });
    // ob names a unit's settings by a path in it, and gives a path to the first unit whose globs match.
    const settings = paths.map((g) => ob("part", "checks", g.replace(/\*+/g, "x"), "--json")).find((r) => r.part === name)?.settings ?? {};
    const value = (k) => settings[k];
    if (!value("run.launch") || !value("run.driver.command")) { unit.why = NO_RUN; continue; }
    // The launch comes first: on Pixie, setup and build may run inside the environment. An Android app on an emulator
    // there, with no hardware behind it, takes its driver over an hour.
    for (const [k, minutes] of [["run.launch", 60], ["run.ready.check", 5], ["run.setup", 60], ["run.build", 40], ["run.driver.command", 120]]) {
      if (!value(k)) continue;
      let r = await sh(value(k), { cwd: checkout, env, minutes });
      // A build the service itself broke off says nothing about the setup.
      for (let i = 1; r.code !== 0 && /ended infrastructure\//.test(r.output) && i < 4; i++) { log(`proof of ${name}: ${k} failed on Pixie's side, trying again`); r = await sh(value(k), { cwd: checkout, env, minutes }); }
      steps.push({ step: k, ...r });
      log(`proof of ${name}: ${k} ${r.code === 0 ? "passed" : `failed (${r.code})`} after ${r.minutes} min`);
      if (r.code !== 0) { unit.why = `${k} failed (${r.code})`; break; }
    }
    unit.proven = !unit.why;
  }
  return { proven: listed.length > 0 && Object.values(units).every((u) => u.proven), units };
}
