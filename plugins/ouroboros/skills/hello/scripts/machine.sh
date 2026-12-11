#!/usr/bin/env bash
# The machine facts /ob:hello reads before round one: one JSON object on stdout, in a few seconds.
# Every probe runs at once and is cut at 5 s, so a hung daemon or network costs nothing more. It reads only
# the programs on PATH, envd's config and user service, and the Pixie address.
#   gh       gh auth status
#   docker   docker info answers; the user is in the docker group
#   node     its version (the command center needs 24 or later)
#   envd     pixie-env --version; pixie-env ls exits 0; the pixie-envd user service and the envd build it starts;
#            whether that build is at least the plugin's bundled one; config.yaml's local projects and hosted address
#   pixie    OB_PIXIE_ENV_ADDRESS, else https://envd.pixie.ai, answering GET /.well-known/pixie-env.json
#   plugins  claude plugin list --json, as name@marketplace
# Usage: machine.sh   (from the project's checkout)
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-$(cd "$HERE/../../.." && pwd)}"
STATE="${PIXIE_ENV_HOME:-$HOME/.pixie-env}"
PIXIE_ADDRESS="${OB_PIXIE_ENV_ADDRESS:-https://envd.pixie.ai}"
PIXIE_ADDRESS="${PIXIE_ADDRESS%/}"
# ob tools ensure envd puts its programs in ~/.local/bin.
export PATH="$HOME/.local/bin:$PATH"
W="$(mktemp -d "${TMPDIR:-/tmp}/ob-machine-XXXXXX")"
trap 'rm -rf "$W"' EXIT

# cut5 CMD...: runs CMD, stopped after 5 s.
if command -v timeout >/dev/null; then cut5() { timeout -k 1 5 "$@"; }
elif command -v gtimeout >/dev/null; then cut5() { gtimeout -k 1 5 "$@"; }
else cut5() { perl -e 'alarm 5; exec @ARGV or exit 127' "$@"; }
fi
# probe NAME CMD...: runs CMD in the background into $W/NAME.out (stdout and stderr) and $W/NAME.rc.
# Output goes to files, never a pipe, so a probe's leftover child can't hold the script open.
probe() {
  local n="$1"; shift
  command -v "$1" >/dev/null || { echo 127 > "$W/$n.rc"; return; }
  ( cut5 "$@" >"$W/$n.out" 2>&1 </dev/null; echo $? >"$W/$n.rc" ) &
}
has() { command -v "$1" >/dev/null && echo 1 || echo 0; }

# The envd build envd's user service starts: the ExecStart (Linux) or ProgramArguments (macOS) path ending in /envd.
case "$(uname -s)" in
  Darwin) UNIT="$HOME/Library/LaunchAgents/com.pixie.envd.plist" ;;
  *) UNIT="$HOME/.config/systemd/user/pixie-envd.service" ;;
esac
SERVICE_ENVD=""
if [ -f "$UNIT" ]; then
  SERVICE_ENVD="$(grep -oE '[^ <>="]*/envd([ <"]|$)' "$UNIT" | head -1 | sed -E 's/[ <"]$//')"
fi
SERVICE_CLI="${SERVICE_ENVD%/envd}/pixie-env"

probe gh gh auth status
probe docker docker info
probe node node --version
probe envdver pixie-env --version
probe envdls pixie-env ls
[ -f "$PLUGIN_ROOT/bin/pixie-env" ] && probe bundled node "$PLUGIN_ROOT/bin/pixie-env" --version
[ -n "$SERVICE_ENVD" ] && [ -f "$SERVICE_CLI" ] && probe servicever node "$SERVICE_CLI" --version
probe pixie curl -fsS --max-time 5 -o /dev/null "$PIXIE_ADDRESS/.well-known/pixie-env.json"
probe plugins claude plugin list --json
wait

IN_GROUP=0; case " $(id -nG 2>/dev/null) " in *" docker "*) IN_GROUP=1 ;; esac

W="$W" STATE="$STATE" PIXIE_ADDRESS="$PIXIE_ADDRESS" UNIT_FOUND="$([ -f "$UNIT" ] && echo 1 || echo 0)" \
SERVICE_ENVD="$SERVICE_ENVD" IN_GROUP="$IN_GROUP" REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)" \
HAS_GH="$(has gh)" HAS_DOCKER="$(has docker)" HAS_ENVD="$(has pixie-env)" \
node - <<'JS'
const fs = require("fs"), path = require("path"), os = require("os");
const E = process.env;
const read = (n) => { try { return fs.readFileSync(path.join(E.W, n), "utf8"); } catch { return ""; } };
const ran = (n) => { const rc = read(`${n}.rc`).trim(); return rc === "" ? null : Number(rc); };
const ok = (n) => ran(n) === 0;
const out = (n) => read(`${n}.out`).trim();
const firstLine = (n) => out(n).split("\n")[0].trim();
const ver = (s) => (/^v?(\d+(?:\.\d+)*[0-9A-Za-z.+_-]*)$/.exec(s) || [])[1];
const cmp = (a, b) => {
  const x = a.split(/[.+_-]/).map((p) => parseInt(p, 10) || 0), y = b.split(/[.+_-]/).map((p) => parseInt(p, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

// envd's config.yaml, read with a small reader for its block maps, block and flow lists and plain or quoted scalars.
function parseYaml(text) {
  const lines = text.split("\n").map((raw) => {
    const s = raw.replace(/\s+#.*$/, "").replace(/^\s*#.*$/, "");
    return { indent: s.length - s.trimStart().length, text: s.trim() };
  }).filter((l) => l.text);
  let i = 0;
  const scalar = (v) => {
    v = v.trim();
    if (/^".*"$/.test(v)) { try { return JSON.parse(v); } catch { return v.slice(1, -1); } }
    if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
    if (v.startsWith("[") && v.endsWith("]")) return v.slice(1, -1).split(",").map((x) => x.trim()).filter(Boolean).map(scalar);
    if (v.startsWith("{") && v.endsWith("}")) {
      const o = {};
      for (const part of v.slice(1, -1).split(",")) { const m = /^\s*([^:]+?)\s*:\s*(.*)$/.exec(part); if (m) o[scalar(m[1])] = scalar(m[2]); }
      return o;
    }
    if (v === "true") return true; if (v === "false") return false; if (v === "null" || v === "~") return null;
    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
    return v;
  };
  const block = (indent) => {
    if (i >= lines.length || lines[i].indent < indent) return null;
    const at = lines[i].indent;
    if (lines[i].text.startsWith("- ") || lines[i].text === "-") {
      const list = [];
      while (i < lines.length && lines[i].indent === at && (lines[i].text.startsWith("- ") || lines[i].text === "-")) {
        const v = lines[i].text.slice(1).trim(); i++;
        list.push(v ? scalar(v) : block(at + 1));
      }
      return list;
    }
    const map = {};
    while (i < lines.length && lines[i].indent === at) {
      const m = /^("[^"]*"|'[^']*'|[^:]+?)\s*:(?:\s+(.*))?$/.exec(lines[i].text);
      i++;
      if (!m) continue;
      const key = scalar(m[1]), v = m[2] ?? "";
      if (/^[|>][-+]?$/.test(v)) { while (i < lines.length && lines[i].indent > at) i++; map[key] = ""; }
      else if (v) map[key] = scalar(v);
      else map[key] = block(at + 1) ?? (i < lines.length && lines[i].indent === at && lines[i].text.startsWith("- ") ? block(at) : null);
    }
    return map;
  };
  return block(0) ?? {};
}
const expand = (p) => (p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);

let cfg = {};
try { cfg = parseYaml(fs.readFileSync(path.join(E.STATE, "config.yaml"), "utf8")) || {}; } catch {}
const oldClientShape = cfg.mode === "client";
const controlOf = (c) => (c && typeof c === "object" && c.control && typeof c.control === "object" ? c.control.url : undefined);
const control = oldClientShape ? controlOf(cfg) : controlOf(cfg.hosted);
// In the older mode: client shape, projects are worktree hints, not local projects.
const projects = oldClientShape ? [] : Object.entries(cfg.projects && typeof cfg.projects === "object" ? cfg.projects : {}).map(([name, p]) => {
  p = p && typeof p === "object" ? p : {};
  const rt = p.runtimes && typeof p.runtimes === "object" ? p.runtimes : {};
  const runtimes = Array.isArray(rt.allowed) ? rt.allowed.map(String) : ["local-compose"];
  if (rt.default && !runtimes.includes(String(rt.default))) runtimes.unshift(String(rt.default));
  return { name, ...(p.repo ? { repo: path.resolve(E.STATE, expand(String(p.repo))) } : {}), runtimes };
});

const envdVersion = ver(firstLine("envdver"));
const bundled = ver(firstLine("bundled"));
// The envd build the service starts: its own pixie-env's version, else the version folder it sits in.
const serviceVersion = E.SERVICE_ENVD ? (ver(firstLine("servicever")) ?? ver(path.basename(path.dirname(E.SERVICE_ENVD)))) : undefined;
const service = E.UNIT_FOUND === "1";
const answers = E.HAS_ENVD === "1" && ok("envdls");

const ghLogin = (/account (\S+)/.exec(out("gh")) || /Logged in to \S+ as (\S+)/.exec(out("gh")) || [])[1];

let plugins = [];
if (ok("plugins")) {
  try {
    const seen = new Set();
    for (const p of JSON.parse(out("plugins"))) {
      if (!p || typeof p.id !== "string") continue;
      // A plugin installed for another project's folder is not this project's.
      if (p.projectPath && E.REPO_ROOT && path.resolve(p.projectPath) !== path.resolve(E.REPO_ROOT)) continue;
      seen.add(p.id);
    }
    plugins = [...seen];
  } catch {}
}

const facts = {
  gh: { present: E.HAS_GH === "1", signedIn: ok("gh"), ...(ok("gh") && ghLogin ? { login: ghLogin } : {}) },
  docker: { present: E.HAS_DOCKER === "1", answers: ok("docker"), inGroup: E.IN_GROUP === "1" },
  node: { ...(ver(firstLine("node")) ? { version: ver(firstLine("node")) } : {}) },
  envd: {
    present: E.HAS_ENVD === "1", ...(envdVersion ? { version: envdVersion } : {}), answers, service,
    ...(serviceVersion ? { serviceVersion } : {}),
    current: service && answers && !!serviceVersion && !!bundled && cmp(serviceVersion, bundled) >= 0,
    projects, ...(control ? { control } : {}), oldClientShape,
  },
  pixie: { address: E.PIXIE_ADDRESS, answers: ok("pixie") },
  plugins,
};
process.stdout.write(JSON.stringify(facts) + "\n");
JS
