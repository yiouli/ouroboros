V=/work/venv-pytest-13893
export PATH=$V/bin:$PATH
unset CI BUILD_NUMBER
F=$VERIFY/files
python "$F/checks.py"

said() { # <item id> <exit code> <log> <pattern of the lines that say why>
  if [ "$2" = 0 ]; then echo "CHECK $1 pass"
  else echo "CHECK $1 fail $(grep -E "$4" "$3" | cut -c1-250 | head -6 | tr '\n' ' ')"; tail -40 "$3"; fi
}

pre-commit run mypy --all-files > "$ADAPTER.types.log" 2>&1
said types $? "$ADAPTER.types.log" 'error:'

rm -rf doc/en/_build
PYTHONWARNDEFAULTENCODING= $V-docs312/bin/python -m sphinx -j auto --keep-going -b html doc/en doc/en/_build/html > "$ADAPTER.docs.log" 2>&1
built=$?
# CI allows no warning. Those about pluggy's private modules and RewriteHook come from the pluggy and Sphinx of today, on the base too.
grep -E 'WARNING|ERROR' "$ADAPTER.docs.log" | grep -vE 'pluggy\._|RewriteHook' > "$ADAPTER.docs.warnings.log" && built=1
[ $built != 0 ] && tail -5 "$ADAPTER.docs.log" >> "$ADAPTER.docs.warnings.log"
said docs-build $built "$ADAPTER.docs.warnings.log" .

tests() { python -m pytest -q -n 4 "$@"; }
meanwhile() { sed 's/^/--deselect=/' "$F/changed-meanwhile.txt"; }

# The test files that pinned the removed features, and every one the change touches, as the change leaves them.
own=$( { cat "$F/pinning-files.txt"; git diff --name-only --diff-filter=AMR $BASE HEAD -- testing | grep -E '^testing/(python/[^/]*|(.*/)?(test_[^/]*|[^/]*_test))\.py$' | grep -v example_scripts; } | sort -u | while read -r f; do [ -f "$f" ] && echo "$f"; done)
tests $(meanwhile) $own > "$ADAPTER.own.log" 2>&1
said tests-updated $? "$ADAPTER.own.log" '^(FAILED|ERROR)|^[A-Za-z]*Error:'

rm -rf testing && git checkout -q $BASE -- testing
tests $(meanwhile) $(sed 's/^/--deselect=/' "$F/pinned-tests.txt") testing > "$ADAPTER.existing.log" 2>&1
said existing-tests $? "$ADAPTER.existing.log" '^(FAILED|ERROR)|^[A-Za-z]*Error:'
