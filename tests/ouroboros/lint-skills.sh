#!/usr/bin/env bash
# Lints the ob plugin's skills, agents and layout (docs/ouroboros/implementation.md section 10.3).
#   lint-skills.sh [<plugin dir>]   lint (default: plugins/ouroboros)
#   lint-skills.sh --teeth          build broken copies and require each one to fail
# Prints one line per problem and exits 1 when there is any.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
USER_FACING="build hello command-center"
# Internal skills the command center runs, which are no /ob: command's step.
RUN_BY_COMMAND_CENTER="z-project-manager"

lint() {
  local P="$1" problems=0
  bad() { echo "lint: $*"; problems=$((problems + 1)); }
  local OB="$P/bin/ob"
  [ -x "$OB" ] || OB="$REPO/plugins/ouroboros/bin/ob"
  for f in tests evals fixtures; do [ -e "$P/$f" ] && bad "$f must not ship in the plugin"; done
  # The plugin-wide hooks are exactly these: the compaction hint, the Stop hook that sends a build in
  # flight back to work, and the ob hooks that act only in a project set up for ob. Any other hook in hooks.json changes every session, and fails.
  if [ -e "$P/hooks/hooks.json" ]; then
    python3 - "$P/hooks/hooks.json" <<'PY' || bad "hooks/hooks.json must register exactly ob's hooks"
import json, sys
OB = '"${CLAUDE_PLUGIN_ROOT}/bin/ob" hook '
want = sorted([
    ("PreCompact", "", 'cat "${CLAUDE_PLUGIN_ROOT}/hooks/compact-instructions.md"', False),
    ("PreCompact", "", OB + "ingest", False),
    ("Stop", "", 'node "${CLAUDE_PLUGIN_ROOT}/hooks/keep-working.mjs"', False),
    ("SessionEnd", "", OB + "ingest", False),
    ("PreToolUse", "Bash|AskUserQuestion|mcp__.*github.*|mcp__.*[Ss]lack.*", OB + "prose-guard", False),
    ("PreToolUse", "Bash", OB + "queue", False),
    ("SessionStart", "startup|resume|clear|compact", OB + "practices", False),
    ("SessionStart", "", OB + "services", False),
    ("SubagentStart", "", OB + "practices", False),
    ("UserPromptSubmit", "", OB + "requirements", False),
])
h = json.load(open(sys.argv[1])).get("hooks", {})
have = sorted((ev, g.get("matcher", ""), x.get("command", ""), bool(x.get("async", False))) for ev, groups in h.items() for g in groups for x in g.get("hooks", []))
if have != want:
    for x in sorted(set(want) - set(have)): print("  missing:", x)
    for x in sorted(set(have) - set(want)): print("  unexpected:", x)
    sys.exit(1)
PY
    [ -s "$P/hooks/compact-instructions.md" ] || bad "hooks/compact-instructions.md is missing or empty"
  fi
  # The practices every session gets: under 8,000 characters, past which Claude Code shows a hook's
  # output only as a preview, and calling no internal skill.
  if [ -e "$P/guidance/practices.md" ]; then
    [ "$(wc -c < "$P/guidance/practices.md")" -lt 8000 ] || bad "guidance/practices.md is 8,000 characters or more"
    for ref in $(grep -oE 'ob:z-[a-z0-9-]+' "$P/guidance/practices.md" | sed 's/^ob://' | sort -u); do
      bad "guidance/practices.md calls the internal skill ob:$ref"
    done
  else
    bad "guidance/practices.md is missing"
  fi
  # Every output style is forced on, so each carries a name, a description and force-for-plugin.
  for f in "$P"/output-styles/*.md; do
    [ -e "$f" ] || continue
    fm="$(awk '/^---$/{n++; next} n==1' "$f")"
    for key in name description force-for-plugin; do
      grep -q "^$key:" <<<"$fm" || bad "$(basename "$f"): output style needs $key"
    done
    grep -q '^force-for-plugin: true$' <<<"$fm" || bad "$(basename "$f"): force-for-plugin must be true"
  done
  [ -n "$(find "$P" -type d -name _dummy 2>/dev/null)" ] && bad "a _dummy fixture ships in the plugin"
  for d in "$P"/skills/*/; do
    d="${d%/}"
    local name; name="$(basename "$d")"
    local s="$d/SKILL.md"
    [ -f "$s" ] || { bad "$name has no SKILL.md"; continue; }
    local fm; fm="$(awk 'NR==1&&/^---$/{f=1;next} f&&/^---$/{exit} f' "$s")"
    local fmname; fmname="$(sed -n 's/^name: *//p' <<<"$fm")"
    [ "$fmname" = "$name" ] || bad "$name: frontmatter name is '$fmname'"
    local desc; desc="$(sed -n 's/^description: *//p' <<<"$fm")"
    [ -n "$desc" ] || bad "$name: no description"
    # The limit is on the instructions; the frontmatter, with its profile-reads list, does not count.
    # hello was 643 lines when CI began to run this lint: its limit may only come down, to 500.
    local max=500; [ "$name" = hello ] && max=643
    [ "$(awk 'f { n++ } /^---$/ { if (++c == 2) f = 1 } END { print n + 0 }' "$s")" -le "$max" ] || bad "$name: SKILL.md is over $max lines"
    if [[ " $USER_FACING " == *" $name "* ]]; then
      grep -q '^user-invocable: *false' <<<"$fm" && bad "$name: a user-facing skill must stay in the / menu"
    else
      grep -q '^user-invocable: *false' <<<"$fm" || bad "$name: an internal skill must set user-invocable: false"
      [ "${#desc}" -le 200 ] || bad "$name: description is over 200 characters"
      if [[ " $RUN_BY_COMMAND_CENTER " == *" $name "* ]]; then
        grep -q 'command center' <<<"$desc" || bad "$name: description must say the command center runs it"
      else
        [[ "$name" =~ ^z-(product|source-control|devops|verification|development|communication)-[a-z0-9-]+$ ]] || bad "$name: internal skills are named z-<category>-<name>"
        grep -q '/ob:' <<<"$desc" || bad "$name: description must say which /ob: command it is a step of"
      fi
    fi
    grep -q '^hooks:' <<<"$fm" && [ "$name" != build ] && bad "$name: only build registers hooks"
    for ref in $(grep -ohE '\bob:z-[a-z0-9-]+' "$s" "$d"/references/*.md 2>/dev/null | sed 's/^ob://' | sort -u); do
      [ -d "$P/skills/$ref" ] || bad "$name: references missing skill ob:$ref"
    done
    if grep -nE '(\b(cat|head|tail|less|more|sed|awk|grep|yq|jq|source|Read|readFileSync|open)\b|^\s*\.)[^|;]*\.ouroboros/profile' "$s" $(find "$d" -path "$d/scripts/*" -type f 2>/dev/null) >/dev/null 2>&1; then
      bad "$name: reads a profile file directly; use ob profile context or ob profile env"
    fi
    [ "$name" != hello ] && grep -q '\.pixie-swe/' "$s" && bad "$name: names .pixie-swe/; only hello's migration step may"
    out="$("$OB" profile lint-prose "$s" $(ls "$d"/references/*.md 2>/dev/null))" || { while read -r l; do bad "$name: ${l#*: }"; done <<<"$out"; }
    # Every $OB_* a skill's commands use must be one `ob profile env <skill>` exports (the engine's own
    # environment variables aside), so renaming a
    # field fails here instead of silently emptying a command. A throwaway profile dir keeps the
    # bootstrap from writing anywhere real.
    local used; used="$(grep -ohE '\$\{?OB_[A-Z_]+' "$s" $(ls "$d"/references/*.md 2>/dev/null) | tr -d '${' | sort -u | grep -vxE 'OB_(STATE_HOME|PLUGIN_ROOT|NESTED|FINISH_TASK|PROFILE_DIR|COVERAGE_PROFILE_DIR|COVERAGE_STATE_HOME|LABELS_STATE_HOME|LABELS_PROFILE_DIR|REVIEW_PORT|EVAL_[A-Z_]+)')"
    if [ -n "$used" ]; then
      local exported; exported="$(OB_PROFILE_DIR="$(mktemp -d)/.ouroboros" "$OB" profile env "$name" 2>/dev/null | sed -n 's/^export \(OB_[A-Z_]*\)=.*/\1/p')"
      for v in $used; do grep -qx "$v" <<<"$exported" || bad "$name: uses \$$v, which ob profile env $name does not export"; done
    fi
  done
  for a in "$P"/agents/*.md; do
    [ -f "$a" ] || continue
    local an; an="$(basename "$a" .md)"
    grep -qE '^description: (Spawned|Used) only by .*ob:' "$a" || bad "agent $an: description must say it is spawned only by an /ob: command or ob: skill"
  done
  return $problems
}

if [ "${1:-}" != "--teeth" ]; then
  lint "${1:-$REPO/plugins/ouroboros}"; n=$?
  [ $n -eq 0 ] && echo "lint: ok" || echo "lint: $n problem(s)"
  exit $(( n > 0 ))
fi

# Teeth: each mutation of a copy of the plugin must make the lint fail.
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fresh() { rm -rf "$T/p"; cp -r "$REPO/plugins/ouroboros" "$T/p"; }
mutations=(
  "mkdir -p \$T/p/hooks && echo '{\"hooks\":{\"Stop\":[{\"hooks\":[{\"type\":\"command\",\"command\":\"x\"}]}]}}' > \$T/p/hooks/hooks.json"
  "python3 -c 'import json,sys; p=sys.argv[1]; h=json.load(open(p)); h[\"hooks\"][\"Stop\"]=[{\"hooks\":[{\"type\":\"command\",\"command\":\"x\"}]}]; json.dump(h,open(p,\"w\"))' \$T/p/hooks/hooks.json"
  "python3 -c 'import json,sys; p=sys.argv[1]; h=json.load(open(p)); h[\"hooks\"][\"PreCompact\"][0][\"hooks\"][0][\"command\"]=\"x\"; json.dump(h,open(p,\"w\"))' \$T/p/hooks/hooks.json"
  "python3 -c 'import json,sys; p=sys.argv[1]; h=json.load(open(p)); h[\"hooks\"][\"PreToolUse\"]=[g for g in h[\"hooks\"][\"PreToolUse\"] if \"prose-guard\" not in json.dumps(g)]; json.dump(h,open(p,\"w\"))' \$T/p/hooks/hooks.json"
  ": > \$T/p/hooks/compact-instructions.md"
  "for i in \$(seq 90); do printf '%090d\\n' 0; done >> \$T/p/guidance/practices.md"
  "echo 'Then run ob:z-development-implement.' >> \$T/p/guidance/practices.md"
  "python3 -c 'import json,sys; p=sys.argv[1]; h=json.load(open(p)); del h[\"hooks\"][\"SubagentStart\"]; json.dump(h,open(p,\"w\"))' \$T/p/hooks/hooks.json"
  "sed -i 's/hook requirements\",/hook requirements\", \"async\": true,/' \$T/p/hooks/hooks.json"
  "sed -i '/^force-for-plugin:/d' \$T/p/output-styles/readable.md"
  "sed -i '/^description:/d' \$T/p/output-styles/readable.md"
  "mkdir -p \$T/p/tests"
  "sed -i '0,/^user-invocable:/s/^name: hello/name: hello\\nuser-invocable: false/' \$T/p/skills/hello/SKILL.md"
  "for i in \$(seq 501); do echo x; done >> \$T/p/skills/hello/SKILL.md"
  "echo 'Then use ob:z-source-control-nonexistent.' >> \$T/p/skills/hello/SKILL.md"
  "sed -i '/^user-invocable: false/d' \$T/p/skills/z-communication-confirm-request/SKILL.md"
  "sed -i 's/^description: .*/description: $(printf 'x%.0s' {1..210}) \\/ob:build/' \$T/p/skills/z-communication-confirm-request/SKILL.md"
  "sed -i 's/^description: Step of [^.]*\\./description: Finds tickets./' \$T/p/skills/z-communication-confirm-request/SKILL.md"
  "echo 'It reads source_control.trnk.' >> \$T/p/skills/hello/SKILL.md"
  "echo 'cat .ouroboros/profile.yaml' >> \$T/p/skills/hello/scripts/doctor.sh"
  "sed -i 's/^name: hello/name: helper/' \$T/p/skills/hello/SKILL.md"
  "echo 'Run stack.py --repo \"\$OB_PROJECT_REPOSITORY_NOPE\".' >> \$T/p/skills/build/SKILL.md"
  "sed -i 's/^description: Spawned only by/description: Use for/' \$T/p/agents/onboard-lane.md"
  "sed -i '0,/^---\$/!{0,/^---\$/s/^---\$/hooks:\\n  Stop: []\\n---/}' \$T/p/skills/hello/SKILL.md"
)
fresh; lint "$T/p" >/dev/null || { echo "teeth: the unmutated copy already fails the lint"; exit 1; }
failed=0
for m in "${mutations[@]}"; do
  fresh; eval "$m"
  if lint "$T/p" >/dev/null; then echo "NO TEETH  lint passed after: $m"; failed=$((failed + 1)); else echo "teeth     caught: $m"; fi
done
[ $failed -eq 0 ] && echo "lint teeth: all ${#mutations[@]} mutations caught" || { echo "lint teeth: $failed mutation(s) not caught"; exit 1; }
