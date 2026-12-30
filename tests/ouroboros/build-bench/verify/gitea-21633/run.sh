set -eu
[ -d /work/verify-repo ] || exit 1
. "$VERIFY/files/env.sh"
# From here on a failed step is a result, not the end.
set +e
L=$(mktemp -d)
timeout 25m node "$VERIFY/files/check.mjs" "$ADAPTER"
# The rest may write into the checkout.
timeout 2m git clean -fdq

# The project's own tests of diffs, markup, the repository pages and templates, with those the change adds or edits, as they
# are in the change: it may alter an internal signature and its callers in the tests.
own=$(git diff --name-only --diff-filter=AMR "$BASE" HEAD -- '*_test.go')
pkgs=$(for f in $own; do dirname "$f"; done | grep -v '^tests/' | sort -u | sed 's|^|./|')
names=$(for f in $(echo "$own" | grep '^tests/integration/'); do git diff -U0 "$BASE" HEAD -- "$f" | grep -oE 'func Test\w+' | cut -c6-; done | sort -u | sed 's/$/$/' | paste -sd'|')
failed=""
# The Go tests refuse to run as root, so they run as another user, in a copy of the checkout with what was built.
id bench > /dev/null 2>&1 || useradd -m bench
rm -rf /work/as-bench /home/bench/tmp
runuser -u bench -- mkdir /home/bench/tmp
git clone -q . /work/as-bench
cp -r gitea /work/as-bench/
cp -r public/assets /work/as-bench/public/
chown -R bench /work/as-bench
as_bench() { runuser -u bench -- env -u GITEA_I_AM_BEING_UNSAFE_RUNNING_AS_ROOT HOME=/home/bench TMPDIR=/home/bench/tmp PATH="$PATH" GOMODCACHE=/work/gomod GITEA_TEST_DATABASE=sqlite sh -c "cd /work/as-bench && $1"; }
as_bench "go test -timeout 15m ./services/gitdiff/... ./modules/markup/... ./modules/templates/... ./routers/web/... $(echo $pkgs)" > "$L/unit.log" 2>&1 || failed="$failed $(grep -hE '^(--- FAIL|FAIL)' "$L/unit.log" | sort -u | head -8 | tr '\n\t' '  ')"
as_bench "go test -timeout 25m -run '^(TestCompare|TestPullDiff|TestPullView|TestPullCompare|TestPullCreate|TestPullReview|TestRepoCommits|TestViewRepo${names:+|$names})' ./tests/integration" > "$L/integration.log" 2>&1 || failed="$failed $(grep -hE '^ *--- FAIL|^FAIL|panic:' "$L/integration.log" | sort -u | head -8 | tr '\n\t' '  ')"
pnpm exec vitest > "$L/vitest.log" 2>&1 || failed="$failed $(grep -E 'FAIL|Error' "$L/vitest.log" | sort -u | head -8 | tr '\n' ' ')"
for f in unit integration vitest; do echo "== $f"; grep -vE '^(ok|\?)' "$L/$f.log" | tail -25; done
echo "CHECK existing-tests $([ -z "$failed" ] && echo pass || echo "fail $failed")"
git reset -q --hard; git clean -fdq

bad=""
for t in lint-go lint-editorconfig fmt-check tidy-check lint-js lint-css lint-json lint-templates; do
  timeout 20m make "$t" > "$L/$t.log" 2>&1 || { bad="$bad $t: $(grep -vE '^(make|Please|Running)' "$L/$t.log" | tail -4 | cut -c1-200 | tr '\n' ' ');"; echo "== $t"; tail -30 "$L/$t.log"; }
  git reset -q --hard
done
echo "CHECK lint $([ -z "$bad" ] && echo pass || echo "fail $bad")"
