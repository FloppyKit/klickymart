FROM node:24-alpine AS build

WORKDIR /app

COPY packages/protocol ./packages/protocol
COPY packages/core ./packages/core
COPY community-node ./community-node
COPY site/public/client ./client-static

WORKDIR /app/community-node
RUN npm install --no-audit --no-fund

WORKDIR /app/packages/protocol
RUN npm install --no-audit --no-fund && /app/community-node/node_modules/.bin/tsc -p tsconfig.json

WORKDIR /app/packages/core
RUN /app/community-node/node_modules/.bin/tsc -p tsconfig.json

WORKDIR /app/community-node
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine AS runtime

WORKDIR /app
RUN mkdir -p /data && chown -R node:node /data

COPY --from=build --chown=node:node /app/packages/protocol/package.json ./packages/protocol/
COPY --from=build --chown=node:node /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=build --chown=node:node /app/packages/protocol/node_modules ./packages/protocol/node_modules
COPY --from=build --chown=node:node /app/packages/core/package.json ./packages/core/
COPY --from=build --chown=node:node /app/packages/core/dist ./packages/core/dist
COPY --from=build --chown=node:node /app/community-node/package.json ./community-node/
COPY --from=build --chown=node:node /app/community-node/dist ./community-node/dist
COPY --from=build --chown=node:node /app/community-node/node_modules ./community-node/node_modules
COPY --from=build --chown=node:node /app/client-static ./client-static

USER node
WORKDIR /app/community-node

ENV HOST=0.0.0.0
ENV PORT=8787
ENV KM_DB_PATH=/data/community.sqlite
ENV KM_CLIENT_DIR=/app/client-static
ENV KM_SYNC_INTERVAL_S=86400

EXPOSE 8787
CMD ["node", "dist/cli.js"]
