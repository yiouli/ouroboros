# One Dockerfile, three targets: migrate, worker (also the scheduler) and the API (the default).
FROM postgres:16-alpine AS migrate
COPY services/api/migrations /migrations
COPY services/api/migrate.sh /migrate.sh
CMD ["sh", "/migrate.sh"]

FROM node:24-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-client && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_NO_WARNINGS=1
COPY packages/shared packages/shared
COPY services/api/src services/api/src

FROM runtime AS worker
CMD ["node", "services/api/src/worker.ts"]

FROM runtime AS api
EXPOSE 3003
CMD ["node", "services/api/src/server.ts"]
