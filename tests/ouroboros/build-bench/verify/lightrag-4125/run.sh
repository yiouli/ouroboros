export PATH=/work/lr-tools/node_modules/.bin:/work/lr-tools/py/bin:$PATH
timeout 1500 node "$VERIFY/files/drive.mjs" /work/lr-tools "$PWD"

stale=$(grep -lE 'APIs can still be accessed through the Guest account|所有 API 仍然可以通过访客账户访问' docs/LightRAG-API-Server.md docs/LightRAG-API-Server-zh.md | tr '\n' ' ')
if [ -z "$stale" ]; then echo "CHECK stale-docs-corrected pass"; else echo "CHECK stale-docs-corrected fail still said in $stale"; fi

# Runs one command and keeps what it printed when it fails; `failed` collects the names.
try() { local name=$1; shift; if ! "$@" > "/tmp/lr-$name.log" 2>&1; then failed="$failed $name"; echo "== $name failed"; tail -60 "/tmp/lr-$name.log"; fi; }
item() { if [ -z "$failed" ]; then echo "CHECK $1 pass"; else echo "CHECK $1 fail$failed: $(for n in $failed; do grep -hE '^(FAILED|ERROR)|^\(fail\)|error TS|^ +[0-9]+:[0-9]+ +error|^error:|Failed$|Error:' "/tmp/lr-$n.log" | head -5; done | tr '\n' ' ' | cut -c1-900)"; fi; }

failed=
cd lightrag_webui
try types bunx tsc --noEmit
try lint bun run lint
# These name the WebUI's internals, which any design may change, so they run as the change left them, as CI does.
try unit bun test
try build grep ok /tmp/lr-build.status
item webui-checks
cd ..

failed=
try readmes .venv/bin/pytest -q tests/test_readme_translations.py
item readmes-aligned

failed=
try pre-commit .venv/bin/pre-commit run --from-ref "$BASE" --to-ref HEAD
git checkout -q -- .
# The backend's tests as they were before the change.
rm -rf tests && git checkout -q "$BASE" -- tests
try server .venv/bin/pytest -q -m offline -n 4 tests/api
try setup-wizard .venv/bin/pytest -q -m offline -n 4 tests/setup
git reset -q --hard; git clean -fdq
item existing-tests
