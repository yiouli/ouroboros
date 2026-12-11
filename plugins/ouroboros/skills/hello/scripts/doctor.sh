#!/usr/bin/env bash
# Checks what ouroboros needs on this machine and in this repo. Prints one line per check:
#   ok|warn|missing  <check>: <detail>
# Always exits 0: it reports, and the caller decides what to do.
set -u
OB="${OB_BIN:-$(dirname "$(dirname "$(dirname "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)")")")/bin/ob}"
say() { printf '%-8s %s: %s\n' "$1" "$2" "$3"; }
have() { command -v "$1" >/dev/null 2>&1; }

if have node; then
  v="$(node -p 'process.versions.node.split(".").map(Number)' 2>/dev/null | tr -d '[] ')"
  major="${v%%,*}"; minor="$(echo "$v" | cut -d, -f2)"
  if [ "${major:-0}" -gt 22 ] || { [ "${major:-0}" -eq 22 ] && [ "${minor:-0}" -ge 13 ]; }; then say ok node "$(node --version)"; else say missing node "$(node --version) is older than 22.13; ob needs Node 22.13 or later"; fi
else say missing node "not installed; ob needs Node 22.13 or later"; fi

if have git; then say ok git "$(git --version | cut -d' ' -f3)"; else say missing git "not installed"; fi

if have gh; then
  if gh auth status >/dev/null 2>&1; then say ok gh "logged in"; else say missing gh "not logged in; run: gh auth login --web --git-protocol https && gh auth setup-git (/ob:build opens PRs and reads tickets)"; fi
else say missing gh "not installed; /ob:build needs it for PRs and issues"; fi

if have jq; then say ok jq "$(jq --version)"; else say warn jq "not installed; some skill scripts use it"; fi
if have docker; then
  if docker info >/dev/null 2>&1; then say ok docker "the daemon answers"; else say warn docker "installed, but this user cannot reach the daemon; add the user to the docker group and start a new login"; fi
else say warn docker "not installed; local environments through envd need it"; fi

if have pixie-env; then
  if pixie-env status >/dev/null 2>&1 || [ -S "${PIXIE_ENV_HOME:-$HOME/.pixie-env}/envd.sock" ]; then say ok envd "the daemon is reachable"; else say warn envd "pixie-env is installed but its daemon is not running; start envd"; fi
else say warn envd "not installed; units that run through envd can't start"; fi

root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
if [ -x "$OB" ]; then
  if out="$("$OB" profile validate 2>&1)"; then say ok profile "$out"; else say missing profile "$(echo "$out" | head -3 | tr '\n' ' ')"; fi
else say missing ob "the bundled ob command was not found at $OB"; fi
# Each access /ob:hello set up but that is not proven now, as access-<part>-<name> for a part's own
# record and access-<name> for a project-wide one; one not set up says nothing.
if [ -x "$OB" ] && have node; then
  "$OB" access list --json 2>/dev/null | node -e 'try { for (const r of JSON.parse(require("fs").readFileSync(0, "utf8"))) if (["failing", "stale", "desk only", "never proven"].includes(r.state)) console.log((r.part && r.part !== "project" ? r.part + "-" : "") + r.name + "\t" + r.state); } catch {}' 2>/dev/null |
    while IFS="$(printf '\t')" read -r name state; do say warn "access-$name" "$state; run /ob:hello"; done
fi

# The command center's own lookup: PIXIE_RELAY_CONFIG, else config.yaml in its state folder.
if [ -f "${PIXIE_RELAY_CONFIG:-${PIXIE_RELAY_STATE_DIR:-$HOME/.pixie-relay}/config.yaml}" ]; then say ok command-center "configured"; fi
exit 0
