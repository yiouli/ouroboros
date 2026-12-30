[ -d /work/verify-repo ] || exit 1 # it resets the checkout it runs in
# Chrome won't start as root with its sandbox on, and the project's tests don't turn it off.
export CHROME_PATH=/work/chrome-as-root
printf '#!/bin/sh\nexec google-chrome --no-sandbox "$@"\n' > "$CHROME_PATH"; chmod +x "$CHROME_PATH"
unset CI
OUT=$(mktemp -d)
AXE=node_modules/axe-core/axe.min.js

# 1. Our own checks: the same runs with the base's Lighthouse and the change's, in one Chrome, with axe counting its rules.
BASEDIR=/work/lighthouse-9622-base
rm -rf "$BASEDIR"; git worktree prune; git worktree add -q --detach "$BASEDIR" "$BASE"
ln -s "$PWD/node_modules" "$BASEDIR/node_modules"
(cd "$BASEDIR" && yarn -s build-report) > "$OUT/base-build.log" 2>&1
[ -f "$AXE.whole" ] || cp "$AXE" "$AXE.whole"
cat "$AXE.whole" "$VERIFY/files/axe-count.js" > "$AXE"
timeout 15m node "$VERIFY/files/probe.mjs" "$BASEDIR" "$OUT/base.json" 2>&1 | grep -v ' LH:' | tail -20
timeout 15m node "$VERIFY/files/probe.mjs" "$PWD" "$OUT/change.json" 2>&1 | grep -v ' LH:' | tail -20
mv "$AXE.whole" "$AXE"
git worktree remove --force "$BASEDIR"
node "$VERIFY/files/judge.mjs" "$OUT/base.json" "$OUT/change.json"

# 2. What CI requires: the tests of gathering, configs, accessibility and the runner, the type check, lint, and the
# smoke tests of accessibility and SEO.
failed=
part() { # <name> <command>...
  local name=$1; shift
  timeout 25m "$@" > "$OUT/$name.log" 2>&1 && return
  echo "== $name"; tail -c 6000 "$OUT/$name.log"
  failed="$failed $name: $(grep -E '^= |error TS|  error  |✘|[1-9][0-9]* (failing|tests failed)' "$OUT/$name.log" | sort -u | head -5 | cut -c1-200 | tr '\n' ' ')"
}
TESTS="core/test/gather core/test/config core/test/runner-test core/test/index-test core/test/user-flow-test core/test/audits/accessibility core/test/audits/agentic"
part change-tests yarn -s mocha $TESTS --retries 2
part types yarn -s type-check
part lint yarn -s eslint --quiet core types cli/test
part smoke yarn -s smoke a11y seo-passing seo-failing --retries=2 -j=2
# The base's versions of the tests the change edited. The screenshot tests look for an image that only image-alt flags but
# ask for another audit, so they ask for image-alt too, as the real change made them.
SPECS=$(git diff --name-only --diff-filter=MD "$BASE" HEAD -- $(git ls-tree -r --name-only "$BASE" core/test | grep -E -- '-test(-pptr)?\.js$'))
if [ -n "$SPECS" ]; then
  git checkout -q "$BASE" -- $SPECS
  sed -i "s/onlyAudits: \['largest-contentful-paint-element', 'aria-required-parent'\]/onlyAudits: ['largest-contentful-paint-element', 'aria-required-parent', 'image-alt']/" core/test/gather/gatherers/full-page-screenshot-test.js
  part base-tests yarn -s mocha $SPECS --retries 2
  git reset -q --hard
fi
if [ -z "$failed" ]; then echo "CHECK existing-tests pass"; else echo "CHECK existing-tests fail$(echo "$failed" | tr '\n' ' ' | cut -c1-900)"; fi
