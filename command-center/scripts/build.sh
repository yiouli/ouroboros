#!/usr/bin/env bash

set -euxo pipefail

if [ -d "dist" ]; then
  rm -rf dist
fi

pnpm lingui:compile
pnpm build:backend
pnpm build:frontend

# The build stamp: the commit this build was made from, which the service reports as the build it runs (design §7.3).
node -e '
const { execFileSync } = require("node:child_process");
const git = (args) => { try { return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };
const commit = git(["rev-parse", "HEAD"]);
const dirty = commit !== null && git(["status", "--porcelain", "--untracked-files=no"]) !== "";
require("node:fs").writeFileSync("dist/build-info.json", JSON.stringify({ commit, dirty, built_at: new Date().toISOString() }) + "\n");
'
