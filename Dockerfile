# syntax=docker/dockerfile:1.7

# ---- Build Stage ----
FROM node:24-bookworm-slim AS builder

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY web/package.json ./web/

RUN pnpm install --frozen-lockfile

COPY shared ./shared
COPY server ./server
COPY web ./web

RUN pnpm --filter @deeproute/server build && pnpm --filter @deeproute/web build

# ---- Runtime Stage ----
FROM node:24-bookworm-slim AS runner

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787
ENV ADMIN_HOST=0.0.0.0
ENV ADMIN_PORT=8788
ENV DEEPROUTE_DB_PATH=/data/deeproute.sqlite
ENV DEEPROUTE_WEB_DIST=/app/web/dist
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
     ca-certificates curl iproute2 iptables wireguard-tools openvpn openssh-client sshpass \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable && corepack prepare pnpm@10.28.2 --activate

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY web/package.json ./web/

RUN pnpm install --prod --frozen-lockfile --filter @deeproute/server...

COPY --from=builder /app/shared ./shared
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist

RUN mkdir -p /data && chown -R node:node /data /app

# The container starts as root only long enough to fix /data ownership, then drops to `node`.
# host-nics / TUN mode sets DEEPROUTE_RUN_AS_ROOT=1 because wg-quick requires UID 0 (NET_ADMIN
# alone is not enough). The chown lets you switch modes without /data becoming unreadable.
COPY --chmod=755 <<'EOT' /usr/local/bin/deeproute-entrypoint
#!/bin/sh
set -e
if [ "$(id -u)" = "0" ] && [ "${DEEPROUTE_RUN_AS_ROOT:-0}" != "1" ]; then
  chown -R node:node /data
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
EOT

ENTRYPOINT ["deeproute-entrypoint"]
EXPOSE 8787 8788
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "server/dist/server/src/index.js"]
