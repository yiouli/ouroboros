#!/usr/bin/env bash
# install-from-plugin.sh, the command center's first install from this ob plugin (design §7.6): it copies
# the plugin folder's committed command center into a scratch state folder, so nothing touches the network
# or the owner's ~/.pixie-relay.
# TEETH: it installs the plugin folder's command center and points current at it, records the folder as
# offered, a second run copies nothing, a copy missing this platform's native library is refused and
# leaves no folder behind, and a run while an update holds the install folder gives up and changes nothing.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN="$(cd "$HERE/../../../../../plugins/ouroboros" 2>/dev/null && pwd)"
SCRIPT="$PLUGIN/skills/hello/scripts/install-from-plugin.sh"
fails=0
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
pass() { echo "ok    $1"; }
fail() { echo "FAIL  $1"; [ -n "${2:-}" ] && echo "      $2"; fails=$((fails + 1)); }

run() { # <plugin folder> <state dir>: the script's JSON on stdout, nothing else
  HOME="$WORK/home" PIXIE_COMMAND_CENTER_SOURCE="$1" bash "$SCRIPT" --state-dir "$2" 2>"$WORK/stderr"
}
field() { node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const v=JSON.parse(d)[process.argv[1]];console.log(v===undefined?"":v)})' "$1"; }

[ -f "$SCRIPT" ] || { fail "install-from-plugin.sh exists" "$SCRIPT"; echo "$fails failed"; exit 1; }
[ -f "$PLUGIN/command-center/relay/dist/bin/command-center.js" ] || { fail "the plugin folder holds the command center bundle" "$PLUGIN"; echo "$fails failed"; exit 1; }

# 1. The first install: a copy of the plugin folder, current pointing at it.
S1="$WORK/state1"
out="$(run "$PLUGIN" "$S1")"
v="$(echo "$out" | field version)"
[ "$(echo "$out" | field ok)" = "true" ] && [ -n "$v" ] && [ "$(echo "$out" | field copied)" = "true" ] \
  && pass "installs the plugin folder's command center" || fail "installs" "$out $(cat "$WORK/stderr")"
[ "$(readlink "$S1/install/current")" = "$v" ] && [ -f "$S1/install/current/command-center/relay/dist/bin/command-center.js" ] \
  && pass "current names the copy, which holds the command" || fail "current link" "$(ls -la "$S1/install" 2>&1)"
[ "$(echo "$out" | field install)" = "$S1/install/$v" ] && pass "prints the copy's folder" || fail "prints the copy's folder" "$out"
grep -q "\"plugin_folder\": \"$PLUGIN\"" "$S1/install/offers.json" 2>/dev/null \
  && pass "records the plugin folder as offered" || fail "offers.json" "$(cat "$S1/install/offers.json" 2>&1)"
[ -z "$(ls -A "$S1/install" | grep -v -e "^$v\$" -e '^current$' -e '^offers.json$')" ] \
  && pass "leaves no partial folder or lock" || fail "leftovers" "$(ls -A "$S1/install")"

# 2. A second run of the same plugin folder copies nothing.
out="$(run "$PLUGIN" "$S1")"
[ "$(echo "$out" | field ok)" = "true" ] && [ "$(echo "$out" | field copied)" = "false" ] && [ "$(readlink "$S1/install/current")" = "$v" ] \
  && pass "a second run copies nothing" || fail "second run" "$out $(cat "$WORK/stderr")"

# 3. A plugin folder without this platform's native library is refused and leaves nothing.
BROKEN="$WORK/broken"
cp -r "$PLUGIN" "$BROKEN" && rm -f "$BROKEN"/command-center/native/ruspty.*.node
S3="$WORK/state3"
out="$(run "$BROKEN" "$S3")"
[ "$(echo "$out" | field ok)" = "false" ] && [ ! -e "$S3/install/current" ] && [ -z "$(ls -A "$S3/install" 2>/dev/null)" ] \
  && pass "refuses a copy without the native library and leaves nothing" || fail "broken copy" "$out $(ls -A "$S3/install" 2>&1)"

# 4. While another live process holds the update lock, it gives up and changes nothing.
S4="$WORK/state4"
mkdir -p "$S4/install"
printf '%s %s' "$$" "$(($(date +%s) * 1000))" >"$S4/install/.update.lock"
out="$(run "$PLUGIN" "$S4")"
[ "$(echo "$out" | field error)" = "update_running" ] && [ ! -e "$S4/install/current" ] \
  && pass "gives up while an update holds the install folder" || fail "update lock" "$out $(cat "$WORK/stderr")"

[ $fails -eq 0 ] && echo "all install checks passed" || { echo "$fails failed"; exit 1; }
