#!/usr/bin/env bash
# The command center's plugin bundle (docs/command-center, design §7.6): the bundle built from this
# checkout's source, in a copy of the plugin folder, runs with Node alone, with no node_modules above it.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
PLUGIN="$REPO/plugins/ouroboros"

fail() { echo "FAIL: $*" >&2; exit 1; }

node "$HERE/bundle.mjs" || fail "the bundle did not build"

WORK="$(mktemp -d)"
SERVER_PID=""
cleanup() { [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT

# A copy of the whole plugin folder, as an install holds it, under a folder with no node_modules above it.
mkdir -p "$WORK/copy" "$WORK/home"
cp -R "$PLUGIN/." "$WORK/copy/"
F="$WORK/copy"
[ -f "$F/command-center/plugin/.claude-plugin/plugin.json" ] || fail "the bundle has no runner plugin"

slug="$(env -i PATH="$PATH" HOME="$WORK/home" node "$F/command-center/relay/dist/bin/command-center.js" setup slug --dir /tmp/My-Proj --json)"
echo "$slug" | grep -q '"slug":"my-proj"' || fail "setup slug printed: $slug"

version="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version)' "$F/command-center/dist/build-info.json")"
[ -n "$version" ] && [ "$version" != "undefined" ] || fail "the stamp has no version"

PORT=$(( 34000 + RANDOM % 1000 ))
env -i PATH="$PATH" HOME="$WORK/home" PIXIE_RELAY_STATE_DIR="$WORK/home/state" \
  node "$F/command-center/dist/main.js" --port "$PORT" > "$WORK/server.log" 2>&1 &
SERVER_PID=$!

got=""
for _ in $(seq 1 60); do
  got="$(curl -s "localhost:$PORT/api/chat/status" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).build.version??"")}catch{console.log("")}})')" || true
  [ -n "$got" ] && break
  kill -0 "$SERVER_PID" 2>/dev/null || { tail -20 "$WORK/server.log" >&2; fail "the service exited"; }
  sleep 1
done
[ "$got" = "$version" ] || { tail -20 "$WORK/server.log" >&2; fail "status build.version is '$got', the stamp says '$version'"; }

echo "ok: bundle matches its source; a copy runs with Node alone and reports version $version"
