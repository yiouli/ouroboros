[ -d /work/verify-repo ] || exit 1 # it resets the checkout it runs in
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NX_DAEMON=false PATH=/work/venv-jgis/bin:$PATH PLAYWRIGHT_BROWSERS_PATH=/work/pw
unset CI # with it, the project's browser tests start a server of their own
OUT=$(dirname "$ADAPTER") LOG=$(mktemp -d)
# say <id> <log>: the CHECK line of a command that just ended, with the errors in its log as the reason
say() { if [ $? = 0 ]; then echo "CHECK $1 pass"; else tail -40 "$2"; echo "CHECK $1 fail $(grep -iE 'error|●|✕|✘|Format issues|^ *×' "$2" | sed 's/\x1b\[[0-9;]*m//g' | head -8 | tr '\n' ';' | cut -c1-900)"; fi; }

# nx would answer from its cache without writing the JupyterLab extension again.
pnpm exec lerna run build --skip-nx-cache --scope @jupytergis/schema --scope @jupytergis/base --scope @jupytergis/jupytergis-core --scope @jupytergis/jupytergis-lab > "$LOG/build" 2>&1 || { tail -60 "$LOG/build"; echo "the change does not build"; exit 1; }
if [ ! -f /work/venv-jgis/installed ]; then
  pip install -q -e python/jupytergis_core -e python/jupytergis_lab
  for p in core lab; do jupyter labextension develop python/jupytergis_$p --overwrite; done
  touch /work/venv-jgis/installed
fi

changed=$(git diff --name-only --diff-filter=d "$BASE" HEAD | grep -E '^(packages|python|ui-tests)/.*\.(ts|tsx|js|css|json)$')
{ [ -z "$changed" ] || { pnpm exec oxlint $changed && pnpm exec oxfmt --check $changed; }; } > "$LOG/lint" 2>&1; say lint "$LOG/lint"

root=$(mktemp -d)
JGIS_EXPOSE_MAPS=1 jupyter lab --config ui-tests/jupyter_server_test_config.py --port 8888 --ServerApp.root_dir="$root" --ServerApp.port_retries=0 --no-browser --allow-root > "$LOG/lab" 2>&1 &
lab=$!
for i in $(seq 90); do curl -fs http://localhost:8888/api > /dev/null && break; sleep 1; done
timeout 30m node "$VERIFY/files/checks.mjs" "$root" "$OUT/screens"

# The project's own tests as they were at the base: the unit tests, and the browser tests of vector layers.
[ "$CHANGE" = real ] || for d in packages/base packages/schema; do git ls-files "$d" | grep '\.spec\.tsx\?$' | xargs -r rm; done
[ "$CHANGE" = real ] || git checkout -q "$BASE" -- $(git ls-tree -r --name-only "$BASE" packages/base packages/schema ui-tests | grep -E '\.spec\.tsx?$|^ui-tests/')
{ (cd packages/schema && pnpm run test) && (cd packages/base && pnpm run test) \
  && (cd ui-tests && pnpm exec playwright test --workers 1 --browser chromium --retries 1 filters geojson-layers graduated-lines); } > "$LOG/tests" 2>&1; say existing-tests "$LOG/tests"
kill $lab; wait $lab 2>/dev/null
git reset -q --hard; git clean -fdq
