set -e
# The dependencies stay from the change before, unless this one changed the lock file.
lock=$(sha256sum package-lock.json | cut -d' ' -f1)
if [ "$(cat node_modules/.verify-lock 2>/dev/null)" != "$lock" ]; then npm ci --ignore-scripts; echo "$lock" > node_modules/.verify-lock; fi
rm -rf bundle packages/core/dist packages/cli/dist
npm run build
npm run bundle
node bundle/gemini.js --version
