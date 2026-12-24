# syntax=docker/dockerfile:1.7

ARG RELAYCAST_ENGINE_VERSION=15.0.0

# Build the engine from this checkout so a source change is exercised by the
# self-host image before the matching npm package is published.
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS engine-build

WORKDIR /workspace
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/a2a/package.json packages/a2a/tsconfig.json ./packages/a2a/
COPY packages/a2a/src ./packages/a2a/src
COPY packages/engine/package.json packages/engine/tsconfig.json ./packages/engine/
COPY packages/engine/src ./packages/engine/src
COPY packages/types/package.json packages/types/tsconfig.json ./packages/types/
COPY packages/types/src ./packages/types/src
RUN npm ci --ignore-scripts --no-audit --no-fund \
  && npm run --workspace @relaycast/a2a build \
  && npm run --workspace @relaycast/types build \
  && npm run --workspace @relaycast/engine build

# Node 24.23.0, pinned to the multi-platform bookworm-slim index so the same
# Dockerfile resolves native linux/amd64 and linux/arm64 images.
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS engine-install
ARG RELAYCAST_ENGINE_VERSION

WORKDIR /opt/relaycast
COPY docker/package.json docker/package-lock.json ./

# No install scripts run: better-sqlite3 ships prebuilt addons for linux/amd64
# and linux/arm64, and the query below proves the one for this platform loads.
RUN test "$(node -p "require('./package.json').dependencies['@relaycast/engine']")" = "$RELAYCAST_ENGINE_VERSION" \
  && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && node -e "const Database=require('better-sqlite3'); const db=new Database(':memory:'); db.prepare('select 1').get(); db.close()" \
  && npm cache clean --force

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
ARG RELAYCAST_ENGINE_VERSION

LABEL org.opencontainers.image.title="Relaycast self-host engine" \
      org.opencontainers.image.description="Single-process Relaycast engine with SQLite or PostgreSQL persistence" \
      org.opencontainers.image.source="https://github.com/AgentWorkforce/relaycast" \
      org.opencontainers.image.version="${RELAYCAST_ENGINE_VERSION}" \
      io.relaycast.engine.version="${RELAYCAST_ENGINE_VERSION}"

ENV NODE_ENV=production \
    PORT=8787 \
    RELAYCAST_DB_PATH=/data/relaycast.db \
    RELAYCAST_ENGINE_VERSION=${RELAYCAST_ENGINE_VERSION} \
    PATH=/opt/relaycast/node_modules/.bin:$PATH

COPY --from=engine-install /opt/relaycast /opt/relaycast
COPY --from=engine-build /workspace/packages/a2a/dist /opt/relaycast/node_modules/@relaycast/a2a/dist
COPY --from=engine-build /workspace/packages/types/dist /opt/relaycast/node_modules/@relaycast/types/dist
COPY --from=engine-build /workspace/packages/engine/dist /opt/relaycast/node_modules/@relaycast/engine/dist
COPY --chmod=0555 docker/entrypoint.mjs docker/entrypoint-core.mjs docker/start.sh /opt/relaycast/

RUN install -d -o node -g node /data /data/relaycast-files

COPY LICENSE NOTICE /opt/relaycast/
COPY packages/engine/LICENSE /opt/relaycast/node_modules/@relaycast/engine/LICENSE
COPY docker/LICENSE /opt/relaycast/docker/LICENSE
WORKDIR /data
VOLUME ["/data"]
EXPOSE 8787
USER node

ENTRYPOINT ["/opt/relaycast/start.sh"]
