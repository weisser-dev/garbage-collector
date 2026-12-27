# syntax=docker/dockerfile:1

# The CLI providers (claude-cli, codex-cli) need the CLI inside the image. Both are left out by default:
#   docker compose build --build-arg WITH_CLAUDE_CLI=true --build-arg WITH_CODEX_CLI=true
# Then log in once; the login is kept in the /config volume (see docker-compose.yml).

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY packages packages
COPY apps apps
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ARG WITH_CLAUDE_CLI=false
ARG WITH_CODEX_CLI=false
ARG CLAUDE_CLI_VERSION=latest
ARG CODEX_CLI_VERSION=latest
RUN if [ "$WITH_CLAUDE_CLI" = "true" ] || [ "$WITH_CODEX_CLI" = "true" ]; then \
      apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*; \
    fi \
 && if [ "$WITH_CLAUDE_CLI" = "true" ]; then npm install -g "@anthropic-ai/claude-code@$CLAUDE_CLI_VERSION"; fi \
 && if [ "$WITH_CODEX_CLI" = "true" ]; then npm install -g "@openai/codex@$CODEX_CLI_VERSION"; fi \
 && npm cache clean --force

WORKDIR /app
ENV NODE_ENV=production \
    PORT=8787 \
    GC_DATA_DIR=/data \
    CLAUDE_CONFIG_DIR=/config/claude \
    CODEX_HOME=/config/codex \
    DISABLE_AUTOUPDATER=1
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/shared/package.json packages/shared/package.json
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/apps/server/package.json apps/server/package.json
COPY --from=build /app/apps/server/dist apps/server/dist
COPY --from=build /app/apps/web/dist apps/web/dist
COPY skills skills
COPY LICENSE ./

RUN mkdir -p /data /config/claude /config/codex && chown -R node:node /data /config
USER node
VOLUME ["/data", "/config"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/api/health`).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/server/dist/main.js"]
