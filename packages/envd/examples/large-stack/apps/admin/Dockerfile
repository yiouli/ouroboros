FROM node:24-alpine
WORKDIR /app
ENV NODE_NO_WARNINGS=1
COPY packages/shared packages/shared
COPY apps/admin apps/admin
EXPOSE 3001
CMD ["node", "apps/admin/server.ts"]
