set -eu
export CARGO_HOME=/work/cargo RUSTUP_HOME=/work/rustup CI=1
export PATH="/work/git/bin:/work/cargo/bin:/work/py-8017/bin:$PATH"
# From here on a failed step is a result, not the end.
set +e
timeout 10m python3 -I "$VERIFY/files/checks.py" target/debug/jj
[ -n "${ONLY:-}" ] && exit 0

L=$(mktemp -d) CFG="--config .cargo/config-ci.toml"
# Left out, since they fail on the base too: one test needs a file it may not remove, and the checks run as root, who may;
# the gpgsm tests can't sign with the certificate they import into Debian's gpgsm.
timeout 40m cargo +1.97.1 nextest run $CFG --workspace --all-targets --all-features --profile ci --retries 1 --status-level fail -E "not test(test_check_out_existing_file_cannot_be_removed) and not test(gpgsm_)" > "$L/tests.log" 2>&1; code=$?
tail -c 6000 "$L/tests.log"
if [ $code = 0 ]; then echo "CHECK project-tests pass"
else echo "CHECK project-tests fail $(grep -aE '^ +(TRY [0-9]+ )?(FAIL|TIMEOUT)|^error' "$L/tests.log" | sed 's/.*\] *//' | sort -u | head -12 | tr '\n' ';')" | cut -c1-900; fi

bad=""
step() { local n=$1; shift; timeout 20m "$@" > "$L/$n.log" 2>&1 || { bad="$bad $n: $(grep -aE '^error|^Diff in|\[MD|==>' "$L/$n.log" | sort -u | head -4 | cut -c1-200 | tr '\n' ' ');"; echo "== $n"; tail -c 4000 "$L/$n.log"; }; }
step format cargo +nightly-2026-11-01 fmt --all -- --check
step clippy cargo +1.99.0 clippy --all-features --workspace --all-targets -- -D warnings
step doc-tests cargo +1.97.1 test $CFG --workspace --doc
step docs env RUSTDOCFLAGS="--deny warnings" cargo +1.97.1 doc $CFG --workspace --no-deps
step markdown rumdl check --config .config/rumdl.toml .
step spelling codespell
echo "CHECK project-lint $([ -z "$bad" ] && echo pass || echo "fail$bad")" | cut -c1-1200
