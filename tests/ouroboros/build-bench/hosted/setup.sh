#!/bin/sh
# One-time setup of the hosted environment's `ob` service for build-bench: the agent toolchain the local box had
# (sandbox/agent.Dockerfile), mitmproxy for the per-case filtering proxies, and its CA in the system trust store.
# Idempotent; writes /work/.setup-done when finished. Logs to /work/setup.log.
set -eu
mkdir -p /work
[ -f /work/.setup-done ] && { echo "setup already done"; exit 0; }
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q --no-install-recommends \
  python3 python3-pip python3-venv python3-dev pipx build-essential git ripgrep jq curl ca-certificates \
  procps less unzip sqlite3 libssl-dev pkg-config
curl -LsSf https://astral.sh/uv/0.5.11/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh
npm install -g --force pnpm@9.15.0 bun@1.1.38 >/dev/null 2>&1 || true
corepack enable || true
# The Claude Code the local runs used (the image pins an older one that may not know the newest models).
npm install -g --force @anthropic-ai/claude-code@2.1.333 >/dev/null 2>&1; claude --version

# mitmproxy's standalone build (bundles its own Python).
arch=$(uname -m); [ "$arch" = aarch64 ] && arch=aarch64 || arch=x86_64
mkdir -p /opt/mitm
curl -LsSf "https://downloads.mitmproxy.org/11.1.3/mitmproxy-11.1.3-linux-${arch}.tar.gz" | tar -xz -C /opt/mitm
# Generate the CA once (shared by every case's proxy) and trust it system-wide.
mkdir -p /work/mitm
/opt/mitm/mitmdump --set confdir=/work/mitm --listen-port 17999 -q & p=$!
for i in $(seq 1 60); do [ -f /work/mitm/mitmproxy-ca-cert.pem ] && break; sleep 0.5; done
kill $p || true
cp /work/mitm/mitmproxy-ca-cert.pem /usr/local/share/ca-certificates/mitm.crt
update-ca-certificates
touch /work/.setup-done
echo "setup done"
