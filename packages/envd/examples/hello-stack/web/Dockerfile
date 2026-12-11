FROM node:22-alpine
ARG API_URL
ENV BUILT_API_URL=$API_URL
WORKDIR /app
COPY server.mjs .
EXPOSE 3000
HEALTHCHECK --interval=2s --retries=30 CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "server.mjs"]
