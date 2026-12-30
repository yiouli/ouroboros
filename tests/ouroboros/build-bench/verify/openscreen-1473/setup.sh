set -eu
[ -d /work/verify-repo ] || exit 1
# The project runs on the node its .nvmrc names; the image has a newer one.
V=$(tr -d 'v \n' < .nvmrc)
NODE=/work/node-$V
if [ ! -x "$NODE/bin/node" ]; then
  mkdir -p "$NODE"
  curl -fsSL --retry 3 "https://nodejs.org/dist/v$V/node-v$V-linux-$(node -p process.arch).tar.gz" | tar -xz --strip-components=1 -C "$NODE"
fi
export PATH="$NODE/bin:$PATH" ELECTRON_SKIP_BINARY_DOWNLOAD=1
node -v || { apt-get update -q && apt-get install -yq --no-install-recommends libatomic1; node -v; }
KEY=$(cat .nvmrc package-lock.json | sha256sum | cut -c1-16)
if [ "$(cat node_modules/.bench-key 2>/dev/null)" != "$KEY" ]; then
  npm ci --no-audit --no-fund || npm ci --no-audit --no-fund
  echo "$KEY" > node_modules/.bench-key
fi
