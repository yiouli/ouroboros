export PATH=/work/venv-pytest/bin:$PATH
unset CI BUILD_NUMBER
python "$VERIFY/files/checks.py"
if python -m pytest -q -p no:cacheprovider testing/test_assertion.py testing/test_config.py testing/test_helpconfig.py > "$ADAPTER.tests.log" 2>&1
then echo "CHECK existing-tests pass"
else echo "CHECK existing-tests fail $(grep -E '^(FAILED|ERROR)' "$ADAPTER.tests.log" | head -5 | tr '\n' ' ')"; tail -60 "$ADAPTER.tests.log"; fi
if [ -n "$(git diff --name-only --diff-filter=A $BASE HEAD -- 'changelog/*.rst')" ]
then echo "CHECK changelog pass"; else echo "CHECK changelog fail no new file under changelog/"; fi
