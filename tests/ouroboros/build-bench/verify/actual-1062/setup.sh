set -eu
[ -d /work/verify-repo ] || exit 1
# The project carries its own yarn. Packages stay between changes, since git clean leaves ignored files.
KEY=$(cat yarn.lock package.json packages/*/package.json | sha256sum | cut -c1-16)
[ "$(cat node_modules/.bench-key 2>/dev/null)" = "$KEY" ] && exit 0
for try in 1 2 3; do
  if node .yarn/releases/yarn-4.19.0.cjs install; then echo "$KEY" > node_modules/.bench-key; exit 0; fi
  sleep 20
done
exit 1
