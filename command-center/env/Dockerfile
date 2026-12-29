# The command center's image for the repo's envd environment (compose.env.yaml at the repo root): built from the repo
# root the way its release builds it (`pnpm --filter "@pixie/command-center..." build`), so the relay package it
# imports is built too. git, jq and uuidgen are what scripts/e2e/prepare_fixture.sh needs to make the e2e fixture
# the service serves. procps holds pgrep, which the supervisor and the sessions' own commands run.
FROM node:24-bookworm-slim
RUN corepack enable && apt-get update \
 && apt-get install -y --no-install-recommends git openssh-client jq uuid-runtime ca-certificates curl gh procps \
 && rm -rf /var/lib/apt/lists/*
# Claude Code on the PATH, the version the owner's machines run, so a check sees what the owner's sessions do
# (run-command-center's driver warns when this machine runs another): without it the web app's /api/feature-flags
# answers 500 (ClaudeCodePathNotFoundError) and every project page shows "Something went wrong". A session it starts
# signs in with the CLAUDE_CODE_OAUTH_TOKEN secret, never an API key. curl and jq let the fixture find its Slack test
# channels, and gh lets a session open pull requests in the scratch repository.
RUN npm install -g @anthropic-ai/claude-code@2.1.341 && claude --version
# The Slack CLI on the PATH, the version the owner's machines run, so run-command-center's app settings step can drive
# the command center's own Slack CLI steps: the app settings push and the login it asks the owner for. The copy's
# HOME holds the CLI's login, which starts logged out.
RUN curl -fsSL https://downloads.slack-edge.com/slack-cli/slack_cli_4.14.0_linux_amd64.tar.gz | tar -xz -C /usr/local bin/slack \
 && slack version --skip-update
WORKDIR /repo
# Install from the manifests alone first, so a change to source only reuses the cached install layer.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/env-spec/package.json packages/env-spec/
COPY packages/envd/package.json packages/envd/
COPY packages/ob-cli/package.json packages/ob-cli/
COPY packages/ouroboros-engine/package.json packages/ouroboros-engine/
COPY packages/verify/package.json packages/verify/
COPY command-center/package.json command-center/.npmrc command-center/
COPY command-center/relay/package.json command-center/relay/
RUN pnpm install --frozen-lockfile --filter "@pixie/command-center..."
COPY . .
RUN pnpm --filter "@pixie/command-center..." build
