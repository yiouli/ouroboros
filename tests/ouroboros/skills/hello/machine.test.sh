#!/usr/bin/env bash
# /ob:hello's machine facts (docs/ob-hello/implementation.md, The machine facts): scripts/machine.sh prints one JSON
# object, each probe cut at 5 s. Every program it calls is a stub here, HOME and PIXIE_ENV_HOME are scratch folders,
# and the Pixie address is a closed local port, so nothing reaches GitHub, Docker or the machine's envd.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
M="$HERE/../../../../plugins/ouroboros/skills/hello/scripts/machine.sh"
NODE_DIR="$(dirname "$(command -v node)")"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ob-machine-test-XXXXXX")"
trap 'rm -rf "$ROOT"' EXIT
fails=0
ok() { echo "ok    $1"; }
bad() { echo "FAIL  $1"; fails=$((fails + 1)); }

# A scratch box: HOME, a state folder, a plugin root whose bundled pixie-env prints BUNDLED, and stubs for
# gh, docker, pixie-env, claude and ob. The stubs read their behavior from variables the case sets.
box() {
  B="$(mktemp -d "$ROOT/box-XXXXXX")"
  mkdir -p "$B/home" "$B/state" "$B/plugin/bin" "$B/stubs"
  stub() { printf '#!/usr/bin/env bash\n%s\n' "$2" > "$B/stubs/$1"; chmod +x "$B/stubs/$1"; }
  stub gh 'case "$*" in "auth status") echo "github.com"; echo "  ✓ Logged in to github.com account octo (keyring)" >&2 ;; *) exit 1 ;; esac'
  stub docker 'case "$1" in info) [ -n "${DOCKER_HANG:-}" ] && exec sleep 30; exit "${DOCKER_RC:-0}" ;; esac'
  stub pixie-env 'case "$1" in --version) echo "${ENVD_VER:-0.2.0}" ;; ls|list) exit "${ENVD_LS:-0}" ;; status) exit 1 ;; *) exit 2 ;; esac'
  stub claude 'case "$*" in "plugin list --json") echo "[{\"id\":\"ob@pixie-swe\",\"scope\":\"user\"},{\"id\":\"ob@pixie-swe\",\"scope\":\"user\"},{\"id\":\"notion@claude-plugins-official\",\"scope\":\"local\",\"projectPath\":\"/elsewhere\"}]" ;; *) exit 1 ;; esac'
  stub ob 'case "$*" in "profile context hello") echo "- Local stack (machine.local_stack): ${LOCAL_STACK:-forbidden}. Whether a full stack may run on this machine." ;; *) exit 1 ;; esac'
  printf '#!/usr/bin/env node\nif (process.argv[2] === "--version") console.log(process.env.BUNDLED_VER ?? "0.2.0");\n' > "$B/plugin/bin/pixie-env"
}
# A user service whose unit starts the envd build in ~/.ouroboros/tools/envd/<version>.
service() {
  local v="$1" d="$B/home/.ouroboros/tools/envd/$1"
  mkdir -p "$d" "$B/home/.config/systemd/user"
  printf '#!/usr/bin/env node\nif (process.argv[2] === "--version") console.log("%s");\n' "$v" > "$d/pixie-env"
  : > "$d/envd"
  printf '[Service]\nExecStart=%s %s\n' "$(command -v node)" "$d/envd" > "$B/home/.config/systemd/user/pixie-envd.service"
}
# Runs machine.sh in the box with the given variables; sets OUT and SECS.
run() {
  local t0=$SECONDS
  OUT="$(cd "$B" && env -i HOME="$B/home" USER=tester PATH="$B/stubs:$NODE_DIR:/usr/bin:/bin" PIXIE_ENV_HOME="$B/state" \
    CLAUDE_PLUGIN_ROOT="$B/plugin" OB_PIXIE_ENV_ADDRESS="http://127.0.0.1:9" "$@" bash "$M" 2>"$B/stderr")"
  SECS=$((SECONDS - t0))
}
# q <expression on o>: the expression's JSON value from OUT.
q() { node -e 'const o = JSON.parse(process.argv[2]); process.stdout.write(JSON.stringify(eval(process.argv[1])))' "$1" "$OUT" 2>/dev/null || echo "<no json>"; }
is() { local got; got="$(q "$2")"; [ "$got" = "$3" ] && ok "$1" || bad "$1: $2 is $got, expected $3"; }

[ -f "$M" ] || { bad "no $M"; echo "$fails failed"; exit 1; }

box; run
is "no envd service: service is false" "o.envd.service" "false"
is "no envd service: current is false" "o.envd.current" "false"
is "gh signed in as its login" "[o.gh.present, o.gh.signedIn, o.gh.login]" '[true,true,"octo"]'
is "plugins list each name@marketplace once, without another project's local one" "o.plugins" '["ob@pixie-swe"]'
is "node's version" "o.node.version" "\"$(node --version | sed 's/^v//')\""
is "the retired local stack is never read" "o.localStack ?? null" "null"

box; cat > "$B/state/config.yaml" <<'EOF'
# envd's local config
gateway:
  port: 7480
projects:
  shop-api:
    repo: /work/shop
    spec: /work/shop/compose.env.yaml
    runtimes:
      default: local-compose
      allowed: [local-compose, ec2]
  shop-web:
    repo: "~/shop"
    runtimes:
      allowed:
        - local-compose
EOF
run
is "a local config with two projects" "o.envd.projects" "[{\"name\":\"shop-api\",\"repo\":\"/work/shop\",\"runtimes\":[\"local-compose\",\"ec2\"]},{\"name\":\"shop-web\",\"repo\":\"$B/home/shop\",\"runtimes\":[\"local-compose\"]}]"
is "a local config has no control and is not the old client shape" "[o.envd.control ?? null, o.envd.oldClientShape]" '[null,false]'

box; cat > "$B/state/config.yaml" <<'EOF'
mode: client
control:
  url: https://envd.example.test
  org: acme
idp:
  issuer: https://idp.example.test
projects:
  shop: { repo: /work/shop }
EOF
run
is "a client config: its control, the old shape, and its hints are no local projects" "[o.envd.control, o.envd.oldClientShape, o.envd.projects]" '["https://envd.example.test",true,[]]'

box; run DOCKER_HANG=1
is "a hung docker info is cut: present, not answering" "[o.docker.present, o.docker.answers]" '[true,false]'
[ "$SECS" -le 9 ] && ok "a hung docker info costs about 5 s ($SECS s)" || bad "machine.sh took $SECS s with a hung docker info"

box; service 0.1.0; run
is "a service older than the bundled envd: service, its version, not current" "[o.envd.service, o.envd.serviceVersion, o.envd.current]" '[true,"0.1.0",false]'
box; service 0.2.0; run
is "a service at the bundled envd that answers is current" "[o.envd.service, o.envd.serviceVersion, o.envd.current]" '[true,"0.2.0",true]'

box; run ENVD_LS=0
is "a running envd with no environment answers (status exits 1, ls exits 0)" "[o.envd.present, o.envd.version, o.envd.answers]" '[true,"0.2.0",true]'
box; run ENVD_LS=1
is "an envd whose ls fails does not answer" "o.envd.answers" "false"

box; run
is "an unanswering Pixie address" "o.pixie" '{"address":"http://127.0.0.1:9","answers":false}'

box; cat > "$B/state/config.yaml" <<'EOF'
projects:
  shop-api:
    repo: /work/shop
    runtimes:
      allowed: [local-compose]
hosted:
  control:
    url: https://envd.example.test
    org: acme
  idp:
    issuer: https://idp.example.test
EOF
run
is "a connected config keeps its local projects beside its hosted block" "[o.envd.control, o.envd.oldClientShape, o.envd.projects.map((p) => p.name)]" '["https://envd.example.test",false,["shop-api"]]'

box; mkdir -p "$B/home/.pixie-env"; printf 'projects:\n  decoy:\n    repo: /decoy\n' > "$B/home/.pixie-env/config.yaml"
printf 'projects:\n  scratch:\n    repo: /scratch\n' > "$B/state/config.yaml"; run
is "PIXIE_ENV_HOME names the state folder, not ~/.pixie-env" "o.envd.projects.map((p) => p.name)" '["scratch"]'

# Every case printed one JSON object and nothing on stderr that stopped it.
! grep -rq "find /" "$M" && ok "machine.sh searches no filesystem" || bad "machine.sh runs a find over the filesystem"
[ $fails -eq 0 ] && echo "all machine facts checks passed" || { echo "$fails failed"; exit 1; }
