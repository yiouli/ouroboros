set -eu
[ -d /work/verify-repo ] || exit 1
# A check that fails must not stop the ones after it.
set +e
export PATH=/work/cm-tools/go/bin:/work/cm-tools:$PATH KUBEBUILDER_ASSETS=/work/cm-tools/controller-tools/envtest GOFLAGS=-buildvcs=false
export TEST_ASSET_ETCD=$KUBEBUILDER_ASSETS/etcd TEST_ASSET_KUBE_APISERVER=$KUBEBUILDER_ASSETS/kube-apiserver TEST_ASSET_KUBECTL=$KUBEBUILDER_ASSETS/kubectl
LOG=$(mktemp -d)
trap 'rm -rf "$LOG"' EXIT

if (cd cmd/controller && go build -o "$LOG/controller" .) > "$LOG/build" 2>&1
then timeout 1500 /work/cm-tools/venv/bin/python -I "$VERIFY/files/checks.py" "$LOG/controller" "$LOG/work" "$PWD/deploy/crds"
else tail -40 "$LOG/build"; fi

changed=$(git diff --name-only --diff-filter=d "$BASE" HEAD -- '*.go' | xargs -r -n1 dirname | sort -u)
root=$PWD
# Runs a command for each changed package, from the module that holds it, with the package's path in it.
per_package() {
  local ok=0 d m
  for d in $changed; do
    m=$d; while [ "$m" != . ] && [ ! -f "$m/go.mod" ]; do m=$(dirname "$m"); done
    (cd "$m" && "$@" "./$(realpath --relative-to=. "$root/$d")") || ok=1
  done
  return $ok
}

lint() { golangci-lint run -c "$root/.golangci.yaml" --timeout 20m --new-from-rev="$BASE" "$@"; }
if per_package lint > "$LOG/lint" 2>&1; then echo "CHECK lint pass"
else tail -60 "$LOG/lint"; echo "CHECK lint fail $(grep -E '^[^ ]+\.go:[0-9]+' "$LOG/lint" | head -5 | tr '\n' ' ')"; fi

project_tests() {
  go test ./pkg/controller/certificates/... ./internal/controller/certificates/... ./pkg/scheduler/... &&
  (cd cmd/controller && go test ./...) && (cd test/integration && go test ./certificates/...) && per_package go test
}
# CI retries nothing, but some of the project's integration tests race their own clock: a second run settles it.
if project_tests > "$LOG/tests" 2>&1 || project_tests > "$LOG/tests" 2>&1; then echo "CHECK project-tests pass"
else grep -E '^(ok|FAIL|---|panic)|_test.go:' "$LOG/tests" | tail -60; echo "CHECK project-tests fail $(grep -E '^(--- FAIL|FAIL)' "$LOG/tests" | head -6 | tr '\n' ' ')"; fi
