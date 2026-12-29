# syntax=docker/dockerfile:1

ARG NODE_IMAGE=node:26-slim

# -----------------------------------------------------------------------------
# Stage 1: Builder (Node 26 + pnpm + NSH 0.10.1 Web static bundle)
# -----------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS builder

WORKDIR /build

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl && \
    rm -rf /var/lib/apt/lists/*

RUN corepack enable 2>/dev/null || npm install -g pnpm@10

ARG NSH_VERSION=0.10.1
ENV CI=true \
    NSH_VERSION=${NSH_VERSION} \
    PATH="/root/.local/bin:/root/.nsh/bin:${PATH}"

RUN curl -fsSL https://nsh.dev/install.sh | sh && \
    nsh component add web

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/app/package.json apps/app/package.json

RUN pnpm install --frozen-lockfile --ignore-scripts

COPY packages/shared packages/shared
COPY apps/server apps/server
COPY apps/app apps/app
COPY scripts scripts

RUN pnpm --filter @yoshiyoshi/shared build && \
    pnpm --filter @yoshiyoshi/server build

ARG R2_ORIGIN=""
RUN if [ -n "$R2_ORIGIN" ]; then \
      bash scripts/package-app.sh --target web --same-origin --r2-origin "$R2_ORIGIN" --out /tmp/web-pkg; \
    else \
      bash scripts/package-app.sh --target web --same-origin --out /tmp/web-pkg; \
    fi

RUN pnpm install --prod --frozen-lockfile --ignore-scripts --prefer-offline

# -----------------------------------------------------------------------------
# Stage 2: Production Runtime (Debian/Node 26 slim + ffmpeg + non-root user)
# -----------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime

WORKDIR /app

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates ffmpeg && \
    rm -rf /var/lib/apt/lists/* && \
    mkdir -p /data/ambient /data/episodes /data/mix-cache /data/tmp /app/web && \
    chown -R node:node /data /app

COPY --chown=node:node --from=builder /build/package.json /build/pnpm-workspace.yaml ./
COPY --chown=node:node --from=builder /build/node_modules ./node_modules
COPY --chown=node:node --from=builder /build/packages/shared/package.json ./packages/shared/package.json
COPY --chown=node:node --from=builder /build/packages/shared/dist ./packages/shared/dist
COPY --chown=node:node --from=builder /build/apps/server/package.json ./apps/server/package.json
COPY --chown=node:node --from=builder /build/apps/server/node_modules ./apps/server/node_modules
COPY --chown=node:node --from=builder /build/apps/server/dist ./apps/server/dist
COPY --chown=node:node --from=builder /tmp/web-pkg/yoshiyoshi /app/web
COPY --chown=node:node --from=builder /build/scripts/generate-dev-ambient.sh ./scripts/generate-dev-ambient.sh
COPY --chown=node:node assets/ambient/LICENSES.md ./assets/ambient/LICENSES.md

ENV NODE_ENV=production \
    YOSHI_HOST=0.0.0.0 \
    YOSHI_PORT=8787 \
    YOSHI_AUTH_MODE=invite \
    YOSHI_DATA_DIR=/data \
    YOSHI_DB_PATH=/data/yoshiyoshi.sqlite \
    YOSHI_AMBIENT_DIR=/data/ambient \
    YOSHI_WEB_DIR=/app/web \
    YOSHI_AUDIO_STORE=local

VOLUME ["/data"]

USER node

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "const port = process.env.YOSHI_PORT || 8787; fetch(`http://127.0.0.1:${port}/api/health`).then(async (r) => { const b = await r.json().catch(() => null); process.exit(r.ok && b && b.ok === true ? 0 : 1); }).catch(() => process.exit(1));"]

CMD ["node", "apps/server/dist/index.js"]
