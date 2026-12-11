# envd's image for the repo's envd environment (compose.env.yaml at the repo root): the envd daemon built from this
# checkout's packages/envd, env-spec and verify, the way CI builds them, so run-envd's driver can talk to it through
# the pixie-env CLI, its gateway and its MCP endpoint. The container has no Docker, so this envd brings no
# environment of its own up: it serves its CLI, gateway and MCP endpoint, and lints specs.
FROM node:24-bookworm-slim
# Programs envd's code and tests start: zip, python3, openssl, ffmpeg, ps and ssh, then cfn-lint and cfn-guard.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl openssl zip unzip python3 python3-pip procps openssh-client ffmpeg jq && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir --break-system-packages cfn-lint==1.61.0
RUN case "$(uname -m)" in aarch64) a=aarch64-linux ;; *) a=linux ;; esac \
 && curl -fsSL "https://github.com/aws-cloudformation/cloudformation-guard/releases/download/3.4.0/cfn-guard-v3-$a-latest.tar.gz" | tar -xz -C /tmp \
 && install -m 755 /tmp/cfn-guard-v3-*/cfn-guard /usr/local/bin/cfn-guard && rm -rf /tmp/cfn-guard-v3-*
RUN corepack enable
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
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter "@pixie/envd..." build \
 && ln -s /repo/packages/envd/dist/bin/envd.js /usr/local/bin/envd \
 && ln -s /repo/packages/envd/dist/bin/pixie-env.js /usr/local/bin/pixie-env \
 && chmod +x packages/envd/dist/bin/*.js
ENV PIXIE_ENV_HOME=/var/lib/envd
CMD ["envd"]
