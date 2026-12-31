#!/usr/bin/env bash
# The ob plugin's harness: the skills lint and its teeth, every hermetic suite under
# tests/ouroboros/skills/, the writing standard's suite in tests/ouroboros/writing/, the suite of this repository's extension in tests/ouroboros/verify/, the
# readability eval's tests (which need uv), the
# freshness of the bundled ob and ob-engine, and claude plugin validate --strict
# (less its one wanted warning: plugin.json has no version, so the plugin is versioned by commit and
# auto-updates from main, as 01fff03f set up).
#   run-all.sh [<filter>...]   suites whose path contains a filter (the lint, bundles and validate always run)
# This proves scripts and layout, not agent behavior; tests/ouroboros/evals.sh grades behavior.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
LOGS="$(mktemp -d)"
BIN="${OB_CLAUDE_BIN:-$(ls -d "$HOME"/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude 2>/dev/null | sort -V | tail -1)}"
BIN="${BIN:-claude}"
ran=0 failed=0
step() { # name, command...
  local name="$1"; shift
  local log="$LOGS/$(echo "$name" | tr '/ ' '__').log"
  if "$@" >"$log" 2>&1; then echo "ok    $name ($(tail -1 "$log"))"; else echo "FAIL  $name (log: $log)"; tail -5 "$log" | sed 's/^/      /'; failed=$((failed + 1)); fi
  ran=$((ran + 1))
}
step "lint" bash "$HERE/lint-skills.sh"
step "lint teeth" bash "$HERE/lint-skills.sh" --teeth
validate() { # every strict finding fails, except the missing version
  # Its exit code counts the version warning, so the JSON report decides.
  { "$BIN" plugin validate --strict --json "$REPO/plugins/ouroboros" || true; } | node -e '
    const r = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const m = r.manifest ?? {};
    const left = [...(m.errors ?? []), ...(m.warnings ?? []).filter((w) => w.path !== "version"),
      ...(r.contents ?? []).flatMap((c) => [...(c.errors ?? []), ...(c.warnings ?? [])])];
    for (const f of left) console.log(`${f.path ?? ""}: ${f.message}`);
    console.log(left.length ? `${left.length} finding(s)` : "valid (no version: versioned by commit)");
    process.exit(left.length ? 1 : 0);'
}
step "plugin validate" validate
step "save-results" node --test "$HERE/save-results.test.mjs"
step "build-bench" node --test "$HERE"/build-bench/{environment,lib,sandbox,sandbox/proxy}/*.test.mjs
step "readability" uv run --quiet --script "$HERE/evals/readability/test.py"
for suite in $(find "$HERE/skills" "$HERE/writing" "$HERE/verify" -name run.sh -not -path '*/evals/*' | sort); do
  rel="${suite#$HERE/}"
  if [ $# -gt 0 ]; then match=0; for f in "$@"; do [[ "$rel" == *"$f"* ]] && match=1; done; [ $match -eq 1 ] || continue; fi
  step "$rel" bash "$suite"
done
echo
echo "$ran suites run, $failed failed. Logs: $LOGS"
[ $failed -eq 0 ]
