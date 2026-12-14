#!/bin/sh
# Setup of the hosted environment's `ob` service for hello-build, which hosted/run.mjs runs once. The service stands in
# for the engineer's machine, so it gets what that machine has and the image lacks:
#   - the real gh, in /opt/gh/bin, which only the hello-build driver puts on PATH: the other evals keep the image's fake;
#   - Google Chrome, which ob's test browser (Playwright MCP) drives to prove a page change;
#   - curl and procps, which the sessions reach for.
set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl procps >/dev/null
if [ ! -x /opt/gh/bin/gh ]; then
  v=2.63.2; arch=$(dpkg --print-architecture)
  mkdir -p /opt/gh
  curl -fsSL "https://github.com/cli/cli/releases/download/v$v/gh_${v}_linux_$arch.tar.gz" | tar -xz -C /opt/gh --strip-components 1
fi
/opt/gh/bin/gh --version | head -1
# The Playwright that @playwright/mcp@0.0.83 (packages/ob-cli/src/browser.ts) runs on.
npx -y playwright@1.64.0-alpha-1790635538000 install --with-deps chrome >/dev/null
google-chrome --version
