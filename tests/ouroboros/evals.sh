#!/usr/bin/env bash
# Graded evals of the ob plugin's behavior. Two kinds of target, both with teeth:
#   - plugin-session targets (evals/<target>/target.mjs): real headless Claude Code sessions with the
#     plugin loaded, graded on transcript and repo state, through `ob-engine eval plugin`;
#   - engine targets (evals/<target>/manifest.json): a rubric graded headless over golden cases,
#     through `ob-engine eval run` and `ob-engine eval teeth`.
#   evals.sh <target or skill>... | --all   [--scenario <id>]... [--broken] [--samples N] [--model M] [--parallel N] [--no-teeth]
# --scenario runs only the named plugin-session scenarios, and no engine target. --broken runs
# them on the target's teeth.mutate copy alone, and exits 1 when that copy fails, as it must. Sessions run one
# at a time unless --parallel says otherwise. A timed-out sample runs again alone, and a scenario
# short of its pass count gets as many samples again, the call made on all of them.
# Targets live in tests/ouroboros/skills/<skill>/evals/<target>/ and tests/ouroboros/evals/<target>/.
# Needs a logged-in Claude Code; makes model calls.
# Each report folder is also saved to the private results repo, yiouli/ob-eval-results, under evals/<target>/<time>/.
# This is not the harness: tests/ouroboros/run-all.sh proves scripts and layout, not behavior.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
ENGINE="$REPO/plugins/ouroboros/bin/ob-engine"
# Every report folder this run writes is saved to the private results repo at the end (lib/save-results.mjs).
STARTED="$(mktemp)"

# The names asked for (targets or skills), and the flags the engine targets honor.
names=(); all=0; samples=""; model="${OB_EVAL_MODEL:-sonnet}"; noteeth=0; scenarios=0; broken=0; args=("$@")
while [ $# -gt 0 ]; do
  case "$1" in
    --all) all=1 ;;
    --samples) samples="$2"; shift ;;
    --model) model="$2"; shift ;;
    --parallel) shift ;;
    --scenario) scenarios=1; shift ;;
    --broken) broken=1 ;;
    --no-teeth) noteeth=1 ;;
    *) names+=("$1") ;;
  esac
  shift
done

engine_failed=0; plugin_names=()
engine_targets=$(find "$HERE/skills" "$HERE/evals" -mindepth 1 -path '*/evals/*/manifest.json' 2>/dev/null | sort)
for name in "${names[@]}"; do
  hit=0
  for m in $engine_targets; do d="$(dirname "$m")"; skill="$(basename "$(dirname "$(dirname "$d")")")"; [ "$(basename "$d")" = "$name" ] || [ "$skill" = "$name" ] && hit=1; done
  [ $hit = 1 ] && [ -z "$(find "$HERE/skills/$name/evals" "$HERE/evals/$name" -name target.mjs 2>/dev/null)" ] || plugin_names+=("$name")
done
if [ $scenarios = 1 ] || [ $broken = 1 ]; then
  engine_targets=""
  [ $all = 0 ] && [ ${#plugin_names[@]} = 0 ] && { echo "evals: --scenario and --broken run plugin-session targets, and none of ${names[*]:-(no target)} is one" >&2; exit 64; }
fi
for m in $engine_targets; do
  d="$(dirname "$m")"; t="$(basename "$d")"; skill="$(basename "$(dirname "$(dirname "$d")")")"
  want=$all; for n in "${names[@]}"; do [ "$n" = "$t" ] || [ "$n" = "$skill" ] && want=1; done
  [ $want = 1 ] || continue
  reports="$HERE/.reports/$t/$(date -u +%Y-%m-%dT%H-%M-%SZ)"; mkdir -p "$reports"
  run=(node "$ENGINE" eval run "$d" --treatment-only --model "$model" --out "$reports"); [ -n "$samples" ] && run+=(--samples "$samples")
  out="$("${run[@]}" 2>&1)"; verdict="$(tail -1 <<<"$out")"
  echo "  engine    $t: $verdict"
  ok=1; grep -q "ALL GREEN" <<<"$verdict" || ok=0
  if [ $noteeth = 0 ]; then
    tout="$(node "$ENGINE" eval teeth "$d" --model "$model" --out "$reports" 2>&1)"
    echo "  teeth     $t: $(grep -E 'rate' <<<"$tout" | tr '\n' ';' | sed 's/  */ /g')"
    grep -q "TEETH ✓" <<<"$tout" || ok=0
  fi
  [ $ok = 1 ] && echo "PASS  $t (engine target)  report: $reports" || { echo "FAIL  $t (engine target)  report: $reports"; engine_failed=1; }
done

# Plugin-session targets: everything else, unless only engine targets were asked for.
if [ $all = 1 ] || [ ${#plugin_names[@]} -gt 0 ]; then
  # Every flag and its value goes through; a name goes through only when it names a plugin target.
  pass=(); i=0
  while [ $i -lt ${#args[@]} ]; do
    a="${args[$i]}"
    case "$a" in
      --samples|--model|--parallel|--scenario) pass+=("$a" "${args[$((i + 1))]:-}"); i=$((i + 2)); continue ;;
      --*) pass+=("$a") ;;
      *) for p in "${plugin_names[@]}"; do [ "$p" = "$a" ] && { pass+=("$a"); break; }; done ;;
    esac
    i=$((i + 1))
  done
  node "$ENGINE" eval plugin --root "$HERE" --plugin "$REPO/plugins/ouroboros" "${pass[@]}"; plugin_rc=$?
else
  plugin_rc=0
fi
find "$HERE/.reports" -mindepth 2 -maxdepth 2 -type d -newer "$STARTED" 2>/dev/null | while read -r d; do
  node "$HERE/lib/save-results.mjs" "$d" "evals/$(basename "$(dirname "$d")")/$(basename "$d")"
done
rm -f "$STARTED"
[ $engine_failed = 0 ] && [ $plugin_rc = 0 ]
