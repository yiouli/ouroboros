# The ob unit's image for its envd environment (compose.env.yaml at the repo root): Claude Code with the repo at
# /repo, so a headless session can load the ob plugin from plugins/ouroboros. The plugin's commands are committed
# bundles (plugins/ouroboros/bin).
FROM node:24-bookworm-slim
# jq is for the evals' stand-in for gh, which answers --jq through it, and make for the fixture repos they set up.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates jq make && rm -rf /var/lib/apt/lists/*
# Claude Code, pinned. A session signs in with the CLAUDE_CODE_OAUTH_TOKEN secret, never an API key.
RUN npm install -g @anthropic-ai/claude-code@2.1.333 && claude --version
# uv runs the readability eval's Python scripts (tests/ouroboros/evals/readability), which install their packages on first use.
COPY --from=ghcr.io/astral-sh/uv:0.9.18 /uv /usr/local/bin/uv
WORKDIR /repo
# The checks (typecheck, vitest, bundle check) run here with pnpm and the two packages' dependencies.
# Install from the manifests alone first, so a change to source only reuses the cached install layer.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/env-spec/package.json packages/env-spec/
COPY packages/envd/package.json packages/envd/
COPY packages/ob-cli/package.json packages/ob-cli/
COPY packages/ouroboros-engine/package.json packages/ouroboros-engine/
COPY packages/verify/package.json packages/verify/
COPY command-center/package.json command-center/.npmrc command-center/
COPY command-center/relay/package.json command-center/relay/
RUN corepack enable && pnpm install --frozen-lockfile --filter "@pixie/ob-cli..." --filter "@pixie/ouroboros-engine..."
COPY . .
# ob works inside a git repo with a GitHub origin, and the copied repo has no .git: make one snapshot commit.
# node_modules is gitignored, so the snapshot commit stays clean.
RUN rm -rf .git && git init -q -b main && git add -A \
 && git -c user.name=ob -c user.email=ob@env.invalid commit -qm snapshot \
 && git remote add origin https://github.com/yiouli/pixie-swe.git
# No GitHub here: gh is the evals' fake, which logs each call and answers from the repo's own git state.
RUN printf '#!/bin/sh\nexec node /repo/tests/ouroboros/lib/fake-gh.mjs "$@"\n' > /usr/local/bin/gh && chmod +x /usr/local/bin/gh
# The evals (tests/ouroboros/evals.sh) run as the node user, since Claude Code refuses their permission flag for
# root. Their sessions commit in fixture repos, so that user has a git identity, and a folder for the reports.
RUN mkdir -p tests/ouroboros/.reports && chown node tests/ouroboros/.reports \
 && runuser -u node -- env HOME=/home/node git config --global user.name ob-eval \
 && runuser -u node -- env HOME=/home/node git config --global user.email ob-eval@env.invalid
CMD ["sleep", "infinity"]
