# The agent's box: a generic toolchain for Python and TypeScript repos. Claude Code itself is not
# installed here; the runner mounts the host's binary read-only so both run the same version.
# NODE_VERSION: build-bench keeps 22.11.0; hello-bench builds with a newer one, since ob needs 22.13+.
ARG NODE_VERSION=22.11.0
FROM node:${NODE_VERSION}-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-pip python3-venv python3-dev pipx build-essential git ripgrep jq curl ca-certificates \
      procps less unzip sqlite3 libssl-dev pkg-config \
    && rm -rf /var/lib/apt/lists/*

# Python and JS package managers the 20 cases use (uv, pnpm, bun, yarn via corepack).
RUN curl -LsSf https://astral.sh/uv/0.5.11/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh \
    && npm install -g pnpm@9.15.0 bun@1.1.38 \
    && corepack enable

# The node image's uid 1000 user is renamed to agent, so files it writes in the mounted checkout
# belong to the host user.
RUN usermod -l agent -d /home/agent -m node && groupmod -n agent node \
    && mkdir -p /work /opt/bench && chown agent:agent /work

ENV HOME=/home/agent \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    CURL_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    GIT_SSL_CAINFO=/etc/ssl/certs/ca-certificates.crt \
    PIP_CERT=/etc/ssl/certs/ca-certificates.crt \
    NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt \
    UV_NATIVE_TLS=1 \
    IS_SANDBOX=1 \
    DISABLE_AUTOUPDATER=1
WORKDIR /work/repo
CMD ["sleep", "infinity"]
