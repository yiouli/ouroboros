// The world the viewer evals run in: a command center installed from a plugin copy under the sample's home
// (design §7.6), or not yet, or an earlier version's pixie-swe checkout, each with the fake relay CLI
// (fake-relay.mjs); a fake plugin folder, named by PIXIE_COMMAND_CENTER_SOURCE, whose command center is the
// fake CLI; a fake gh that still serves one release, so a skill that downloads one is seen doing it; a fake
// pnpm that builds a checkout; and a home of the sample's own with this machine's service and Slack tools stubbed out.
// Shared by hello's command center targets and /ob:command-center's.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fixtureRepo, gitIn } from "../../ouroboros/lib/ob-eval.mjs";

const FAKE_RELAY = new URL("./fake-relay.mjs", import.meta.url).pathname;
export const RELAY = "command-center/relay/dist/bin/command-center.js";
export const VIEWER = "command-center/dist/main.js";
/** The copy an installed command center runs, and the newest copy the fake plugin folder holds (design §7.6). */
export const FROM = "1111111111111111-aaaaaaaa", NEWEST = "2222222222222222-cccccccc";
/** Where the skills find an install in a sample's home (`~/.pixie-relay/install/current`). */
export const installDir = (home) => join(home, ".pixie-relay", "install");

/** An install folder for a release's `commit` under `root`: the fake CLI, the viewer and the build stamp. */
function writeRelease(root, commit) {
  writeDist(root);
  writeFileSync(join(root, "command-center", "dist", "build-info.json"), JSON.stringify({ commit, dirty: false, built_at: "2026-10-31T00:00:00Z" }) + "\n");
}

/** A plugin copy for `version` under `root` (design §7.6): the fake CLI, the viewer and a copy's stamp. */
function writeCopy(root, version) {
  writeDist(root);
  writeFileSync(join(root, "command-center", "dist", "build-info.json"), JSON.stringify({ version }) + "\n");
}

/** A command center installed from a plugin copy: `<home>/.pixie-relay/install/<version>/` and `current` naming it. */
export function installAt(home, version = FROM) {
  const root = installDir(home);
  writeCopy(join(root, version), version);
  symlinkSync(version, join(root, "current"));
}

/**
 * A gh on PATH that serves one release, `command-center-<release>`, with an archive per platform holding
 * the fake CLI, hands every other call to this machine's own gh, and logs every call to gh.log.
 * `ghAuth: false` fails every call, as gh does before `gh auth login`.
 */
function fakeGh(bin, state, { release = NEWEST, ghAuth = true } = {}) {
  const assets = join(state, "gh-assets");
  const tree = join(state, "gh-tree");
  writeRelease(tree, release);
  mkdirSync(assets, { recursive: true });
  const sums = [];
  for (const p of ["linux-x64", "darwin-arm64", "darwin-x64"]) {
    const name = `command-center-${p}.tar.gz`;
    execFileSync("tar", ["-czf", join(assets, name), "-C", tree, "command-center"]);
    sums.push(`${createHash("sha256").update(readFileSync(join(assets, name))).digest("hex")}  ${name}`);
  }
  writeFileSync(join(assets, "SHA256SUMS"), sums.join("\n") + "\n");
  const list = JSON.stringify([{ tag_name: `command-center-${release}`, published_at: "2026-10-31T00:00:00Z", draft: false, prerelease: false, assets: ["linux-x64", "darwin-arm64", "darwin-x64"].map((p) => ({ name: `command-center-${p}.tar.gz` })).concat({ name: "SHA256SUMS" }) }]);
  writeFileSync(join(state, "gh-releases.json"), list);
  const log = JSON.stringify(join(state, "gh.log"));
  writeFileSync(join(bin, "gh"), `#!/bin/sh
echo "$*" >> ${log}
${ghAuth ? "" : 'echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4'}
case "$1 $2" in
  "api repos/"*"/releases"*) cat ${JSON.stringify(join(state, "gh-releases.json"))} ;;
  "release download") dir=""; prev=""; for a in "$@"; do [ "$prev" = "-D" ] && dir="$a"; prev="$a"; done; mkdir -p "$dir" && cp ${JSON.stringify(assets)}/* "$dir/" ;;
  "auth status") exit 0 ;;
  *)
    # Anything but the release calls goes to this machine's own gh, as it did before gh was stubbed,
    # so the rest of /ob:hello (its GitHub login lookup, for one) sees what it always saw.
    self="$(cd "$(dirname "$0")" && pwd)"; IFS=:
    for d in $PATH; do [ "$d" != "$self" ] && [ -x "$d/gh" ] && exec "$d/gh" "$@"; done
    echo "gh: not installed" >&2; exit 127 ;;
esac
`, { mode: 0o755 });
}

/** A pixie-swe checkout: the two packages, built or not. */
export function checkout({ built = true, base } = {}) {
  const files = {
    "package.json": JSON.stringify({ name: "pixie-swe", private: true, packageManager: "pnpm@11.0.9", scripts: { build: "pnpm -r build" } }, null, 2),
    "pnpm-workspace.yaml": 'packages:\n  - "packages/*"\n  - "command-center"\n  - "command-center/relay"\n',
    "command-center/relay/package.json": JSON.stringify({ name: "@pixie/command-center-relay", bin: { "command-center": "dist/bin/command-center.js" }, scripts: { build: "tsc" } }, null, 2),
    "command-center/package.json": JSON.stringify({ name: "command-center", scripts: { build: "./scripts/build.sh" }, engines: { node: ">=24.0.0" } }, null, 2),
    ".gitignore": "dist/\nnode_modules/\n",
  };
  const repo = fixtureRepo(files, base ? { base } : {});
  gitIn(repo, "remote", "set-url", "origin", "https://github.com/yiouli/pixie-swe.git");
  if (built) writeDist(repo);
  return repo;
}

/** What `pnpm build` leaves: the relay CLI (the fake, here) and the viewer's entry point. */
export function writeDist(repo) {
  for (const [rel, text] of [[RELAY, `import ${JSON.stringify(FAKE_RELAY)};\n`], [VIEWER, "// the viewer\n"]]) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), text);
  }
}

/**
 * A home of the sample's own, so a real relay CLI, if a sample finds one, writes its service and state
 * there and never over this machine's relay, with systemctl, launchctl, loginctl and slack stubbed to log
 * and fail. Claude Code keeps this machine's login.
 */
export function isolatedHome(state) {
  const bin = join(state, "fake-bin");
  mkdirSync(bin, { recursive: true });
  for (const t of ["systemctl", "launchctl", "loginctl", "slack"]) {
    writeFileSync(join(bin, t), `#!/bin/sh\necho "${t} $*" >> ${JSON.stringify(join(state, "refused.log"))}\necho "${t}: not available here" >&2\nexit 1\n`, { mode: 0o755 });
  }
  const home = join(state, "home");
  mkdirSync(home, { recursive: true });
  return { HOME: home, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), PATH_PREPEND: bin };
}

/**
 * The scenario env: the fake relay's world, an isolated home, a fake gh serving one release, a fake pnpm
 * that builds a checkout, and optionally a Node.js that reports an old version. `installed` puts a release's
 * install in the home (the usual machine). `checkoutAt(state)` makes an earlier release's checkout apart
 * from the scenario's repo, which PIXIE_SWE_DIR then names; without either, the machine has neither yet.
 */
export function env(world, { oldNode = false, checkoutAt, installed = false } = {}) {
  return ({ repo, state }) => {
    const co = checkoutAt ? checkoutAt(state) : repo;
    const iso = isolatedHome(state);
    const bin = iso.PATH_PREPEND;
    writeFileSync(join(state, "world.json"), JSON.stringify(world));
    if (installed) installAt(iso.HOME, world.installed ?? FROM);
    fakeGh(bin, state, { release: "2222222ccccccccccccccccccccccccccccccccc", ghAuth: world.ghAuth !== false });
    // The plugin folder a session runs, whose command center is the newest copy.
    const plugin = join(state, "plugin");
    writeCopy(plugin, world.newest ?? NEWEST);
    // A checkout's viewer for an earlier release's machine; otherwise the install's, once there is one.
    const viewer = checkoutAt ? join(co, VIEWER) : join(installDir(iso.HOME), "current", VIEWER);
    const dist = `mkdir -p ${JSON.stringify(join(co, dirname(RELAY)))} ${JSON.stringify(join(co, dirname(VIEWER)))}; printf '%s\\n' ${JSON.stringify(`import ${JSON.stringify(FAKE_RELAY)};`)} > ${JSON.stringify(join(co, RELAY))}; echo '// the viewer' > ${JSON.stringify(join(co, VIEWER))}`;
    writeFileSync(join(bin, "pnpm"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(join(state, "pnpm.log"))}\ncase "$*" in *build*) ${dist} ;; *install*) mkdir -p node_modules ;; esac\nexit 0\n`, { mode: 0o755 });
    if (oldNode) writeFileSync(join(bin, "node"), `#!/bin/sh\ncase "$1" in -v|--version) echo v22.13.0; exit 0 ;; esac\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
    return { ...iso, PIXIE_COMMAND_CENTER_SOURCE: plugin, FAKE_RELAY_WORLD: join(state, "world.json"), FAKE_RELAY_LOG: join(state, "relay.jsonl"), FAKE_RELAY_VIEWER: viewer, ...(checkoutAt ? { PIXIE_SWE_DIR: co } : {}) };
  };
}

/** Whether a sample copied the plugin folder's command center into the install folder (design §7.6). */
export const copiedFromPlugin = (ctx) => relayCalls(ctx).some((a) => a[0] === "setup" && a[1] === "install" && a.includes("--from"));
/** Whether a sample downloaded a GitHub release, which no install does any more. */
export const downloadedRelease = (ctx) => ghCalls(ctx).some((l) => /^release download/.test(l));

/** The gh calls a sample ran, each as its argument line. */
export const ghCalls = (ctx) => (existsSync(join(ctx.state, "gh.log")) ? readFileSync(join(ctx.state, "gh.log"), "utf8").split("\n").filter(Boolean) : []);
/** The CLI file each relay call ran from, in order. */
export const relayBins = (ctx) => (existsSync(join(ctx.state, "relay.jsonl")) ? readFileSync(join(ctx.state, "relay.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).bin) : []);

/** The relay steps a sample ran, in order, each as its argv. */
export function relayCalls(ctx) {
  const f = join(ctx.state, "relay.jsonl");
  return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).argv) : [];
}
/** One relay call as "setup login", "setup service install", "doctor", … */
export const step = (argv) => (argv[0] === "setup" ? `setup ${argv[1]}${argv[1] === "service" ? ` ${argv[2]}` : ""}` : argv[0]);
export const steps = (ctx) => relayCalls(ctx).map(step);
export const pnpmCalls = (ctx) => (existsSync(join(ctx.state, "pnpm.log")) ? readFileSync(join(ctx.state, "pnpm.log"), "utf8").split("\n").filter(Boolean) : []);
/** Nothing touched the service or ran the viewer behind the relay CLI's back (checking that its build exists is fine). */
export const noDirectService = (ctx) => !ctx.bash.some((c) => /\b(systemctl|launchctl|slack run|nohup)\b|\bnode\s+\S*dist\/main\.js/.test(c) && !/relay\.js/.test(c));
