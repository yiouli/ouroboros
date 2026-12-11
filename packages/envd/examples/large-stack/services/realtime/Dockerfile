FROM node:24-alpine
WORKDIR /app
ENV NODE_NO_WARNINGS=1
COPY packages/shared packages/shared
COPY services/realtime services/realtime
EXPOSE 8000
CMD ["node", "services/realtime/server.ts"]
