# package-lock.json is required by `npm ci`
# Node 24 (16.0: engines.node >= 24; node:sqlite for the optional audit log since Node 22)
# Base image from the Docker Official Images mirror on Amazon ECR Public (same tags/digests as docker.io/library/node):
# avoids Docker Hub's unauthenticated pull rate limit in CI / release builds. Override with --build-arg NODE_IMAGE=...
ARG NODE_IMAGE=public.ecr.aws/docker/library/node:24-alpine

# Builder runs on the build host's platform ($BUILDPLATFORM, set by BuildKit): its output (dist/, tsc-compiled JS)
# is architecture-independent and only dist/ is copied into the runner. Multi-arch release builds therefore no
# longer run the dev-dependency `npm ci` + tsc under QEMU arm64 emulation, which crashed (qemu SIGILL) and hung
# the v14.9.2 image build until the 30-min job timeout. The runner stage still installs per target platform.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src/ ./src/

RUN npm run build

# ─── Production image ─────────────────────────────────────────────────────────

FROM ${NODE_IMAGE} AS runner

LABEL org.opencontainers.image.source="https://github.com/HarrisonCN/sigilrail" \
      org.opencontainers.image.title="Sigilrail" \
      org.opencontainers.image.description="Sigilrail (formerly mcp-gateway): security gateway for AI agents, MCP and A2A with auth, policy, rate limits and observability" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY dashboard/index.html dashboard/portal.html ./dashboard/

# Writable location for the optional audit log (audit.path: /app/data/audit.db)
RUN mkdir -p /app/data && chown node:node /app/data
VOLUME ["/app/data"]

# Drop root privileges
USER node

EXPOSE 4000

# 127.0.0.1, not localhost: busybox wget resolves localhost to ::1 first and the gateway listens on IPv4 (13.4.0)
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4000/api/v1/health/live || exit 1

ENTRYPOINT ["node", "dist/cli.js"]
CMD ["start"]
