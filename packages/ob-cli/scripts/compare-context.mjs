// Runs `profile context` and `profile env` for every skill and agent of a plugin directory through
// two builds of the ob command, and exits 1 when any output differs.
//   compare-context.mjs <old-bundle> <new-bundle> <plugin-dir> <profile-dir> [--only context|env]
//                       [--old-plugin <dir>]
// <profile-dir> holds one profile.yaml; each run gets a fresh copy, because a build that migrates an
// older profile rewrites it. --old-plugin points the old build at its own plugin directory, for a
// change that edits the skills' lists. Only standard output is compared.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const [oldBundle, newBundle, pluginDir, profileDir] = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
if (!oldBundle || !newBundle || !pluginDir || !profileDir) {
  console.error("usage: compare-context.mjs <old-bundle> <new-bundle> <plugin-dir> <profile-dir> [--only context|env] [--old-plugin <dir>]");
  process.exit(64);
}
const only = flag("--only");
const oldPlugin = flag("--old-plugin") ?? pluginDir;

function names(root) {
  const files = [];
  for (const d of existsSync(join(root, "skills")) ? readdirSync(join(root, "skills")) : []) files.push(join(root, "skills", d, "SKILL.md"));
  for (const a of existsSync(join(root, "agents")) ? readdirSync(join(root, "agents")) : []) files.push(join(root, "agents", a));
  return files.filter((f) => existsSync(f)).map((f) => readFileSync(f, "utf8").match(/^name:[ \t]*(.+?)[ \t]*$/m)?.[1]).filter(Boolean).sort();
}

function run(bundle, plugin, command, name) {
  const dir = mkdtempSync(join(tmpdir(), "ob-compare-"));
  cpSync(resolve(profileDir), dir, { recursive: true });
  try {
    return execFileSync(resolve(bundle), ["profile", command, name], {
      env: { ...process.env, OB_PROFILE_DIR: dir, OB_PLUGIN_ROOT: resolve(plugin) },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (e) {
    return `exit ${e.status}\n${e.stdout ?? ""}`;
  }
}

let differ = 0;
for (const name of names(pluginDir)) {
  for (const command of ["context", "env"]) {
    if (only && only !== command) continue;
    if (run(oldBundle, oldPlugin, command, name) !== run(newBundle, pluginDir, command, name)) {
      console.log(`differs: profile ${command} ${name}`);
      differ++;
    }
  }
}
console.log(differ ? `${differ} difference(s)` : "identical");
process.exit(differ ? 1 : 0);
