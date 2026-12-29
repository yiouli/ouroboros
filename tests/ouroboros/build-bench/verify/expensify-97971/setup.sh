set -e
# Installs the exact node and packages the checkout asks for. node_modules is swapped, not rebuilt, when only the lockfile
# differs from the previous change's (the real change is weeks newer than the base).
V=$(tr -d 'v \n' < .nvmrc)
NODE=/work/node-$V
if [ ! -x "$NODE/bin/node" ]; then
  mkdir -p "$NODE"
  node -e '(async () => { const r = await fetch(process.argv[1]); if (!r.ok) throw new Error(r.status); require("fs").writeFileSync(process.argv[2], Buffer.from(await r.arrayBuffer())); })()' \
    "https://nodejs.org/dist/v$V/node-v$V-linux-$(node -p process.arch).tar.gz" /tmp/node.tgz
  tar -xzf /tmp/node.tgz --strip-components=1 -C "$NODE"
fi
export PATH="$NODE/bin:$PATH"
# Newer node builds need a system library the image lacks.
node -v || { apt-get update -q && apt-get install -yq --no-install-recommends libatomic1; node -v; }
# One change committed a link to its own node_modules. Left in, it would take the place of the packages on every git reset.
if [ -n "$(git ls-files node_modules)" ]; then
  git rm -q --cached node_modules
  git -c user.name=bench -c user.email=bench@invalid commit -qnm "without node_modules"
  rm -rf node_modules
fi
CACHE=/work/expensify-node-modules
KEY=$(cat .nvmrc package-lock.json $(git ls-files patches | sort) | sha256sum | cut -c1-16)
mkdir -p "$CACHE"
if [ "$(cat node_modules/.bench-key 2>/dev/null)" != "$KEY" ]; then
  OLD=$(cat node_modules/.bench-key 2>/dev/null || true)
  if [ -n "$OLD" ]; then rm -rf "$CACHE/$OLD"; mv node_modules "$CACHE/$OLD"; else rm -rf node_modules; fi
  if [ -d "$CACHE/$KEY" ]; then mv "$CACHE/$KEY" node_modules
  else
    # Install scripts build tools for phones and browsers, which no check needs; the project's own patches are applied.
    npm ci --no-audit --no-fund --ignore-scripts || npm ci --no-audit --no-fund --ignore-scripts
    # What scripts/applyPatches.ts does, without bun: every patch in one folder, and a failure stops.
    rm -rf node_modules/.bench-patches; mkdir node_modules/.bench-patches
    find patches -name '*.patch' -exec cp {} node_modules/.bench-patches/ \;
    npx patch-package --patch-dir node_modules/.bench-patches --error-on-fail
    # Another package ships an older tsc under the same name; the project links its own.
    ln -sfn ../typescript/bin/tsc node_modules/.bin/tsc
    echo "$KEY" > node_modules/.bench-key
  fi
fi
