set -eu
[ -d /work/verify-repo ] || exit 1
# The box has no Go. The project pins it with its toolchain line.
GOV=$(sed -n 's/^toolchain //p' go.mod)
if [ "$(/usr/local/go/bin/go env GOVERSION 2>/dev/null)" != "$GOV" ]; then
  rm -rf /usr/local/go
  curl -fsSL --retry 3 "https://go.dev/dl/$GOV.linux-$(dpkg --print-architecture).tar.gz" | tar -xz -C /usr/local
fi
. "$VERIFY/files/env.sh"
corepack enable
pnpm install --frozen-lockfile
# Chromium runs the project's own frontend tests, and ours.
make playwright PLAYWRIGHT_BROWSERS=chromium
go mod download
make frontend
make backend
