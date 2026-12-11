FROM node:24-alpine
WORKDIR /app
ENV NODE_NO_WARNINGS=1
COPY packages/shared packages/shared
COPY services/ingest services/ingest
CMD ["node", "services/ingest/ingest.ts"]
