FROM node:24-alpine
WORKDIR /app
ENV NODE_NO_WARNINGS=1
COPY packages/shared packages/shared
COPY apps/web apps/web
EXPOSE 3000
CMD ["node", "apps/web/server.ts"]
