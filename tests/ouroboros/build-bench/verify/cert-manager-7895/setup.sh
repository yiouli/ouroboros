set -eu
[ -d /work/verify-repo ] || exit 1
# The versions make/_shared/tools/00_mod.mk pins.
T=/work/cm-tools; mkdir -p $T
get() { curl -fsSL --retry 5 --retry-all-errors "$1" -o "$T/dl" && tar -xzf "$T/dl" -C "$T" "${@:2}" && rm "$T/dl"; }
[ -x $T/go/bin/go ] || get https://go.dev/dl/go1.27.4.linux-amd64.tar.gz
[ -x $T/controller-tools/envtest/kube-apiserver ] || get https://github.com/kubernetes-sigs/controller-tools/releases/download/envtest-v1.37.0/envtest-v1.37.0-linux-amd64.tar.gz
[ -x $T/golangci-lint ] || get https://github.com/golangci/golangci-lint/releases/download/v2.15.0/golangci-lint-2.15.0-linux-amd64.tar.gz --strip-components=1 --wildcards '*/golangci-lint'
[ -x $T/venv/bin/python ] || uv venv -q --python 3.13 $T/venv
$T/venv/bin/python -c 'import cryptography' 2>/dev/null || uv pip install -q -p $T/venv/bin/python cryptography==46.0.3
export PATH=$T/go/bin:$PATH
for m in . cmd/controller test/integration; do for i in 1 2 3; do (cd $m && go mod download) && break; [ $i -lt 3 ]; done; done
