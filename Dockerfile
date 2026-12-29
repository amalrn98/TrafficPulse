# Multi-stage production Dockerfile pinned to Node 22 LTS
FROM node:22.24.0-alpine AS base
RUN apk upgrade --no-cache && apk add --no-cache libc6-compat openssl

# Stage 1: Install dependencies with lockfile
FROM base AS deps
WORKDIR /app
# Build tools stay in deps stage only so native addons (better-sqlite3) compile on Alpine musl.
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
COPY packages/classifier/package.json ./packages/classifier/
COPY packages/tracker/package.json ./packages/tracker/
COPY packages/middleware/package.json ./packages/middleware/
COPY packages/harness/package.json ./packages/harness/
COPY apps/dashboard/package.json ./apps/dashboard/
RUN npm ci

# Stage 2: Build packages and Next.js standalone output (defaults to PostgreSQL Prisma schema)
FROM base AS builder
WORKDIR /app
ARG PRISMA_SCHEMA=prisma/schema.postgres.prisma
ENV PRISMA_SCHEMA=${PRISMA_SCHEMA}
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NODE_ENV=production
RUN npm run build --workspace=@trafficpulse/classifier
RUN npm run build --workspace=@trafficpulse/tracker
RUN npm run build --workspace=@trafficpulse/middleware
RUN npm run db:generate --workspace=@trafficpulse/dashboard
RUN npm run build --workspace=@trafficpulse/dashboard

# Stage 3: Minimal production runner
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"
ENV ASN_DB_PATH=/tmp/trafficpulse/ip2asn-combined.tsv.gz

# Non-root user setup
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs && \
    mkdir -p /tmp/trafficpulse && chown nextjs:nodejs /tmp/trafficpulse && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /root/.npm /root/.cache

# Copy minimal standalone build output and static assets
COPY --from=builder --chown=nextjs:nodejs /app/apps/dashboard/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/apps/dashboard/.next/static ./apps/dashboard/.next/static
COPY --from=builder --chown=nextjs:nodejs /app/apps/dashboard/public ./apps/dashboard/public
COPY --from=builder --chown=nextjs:nodejs /app/apps/dashboard/prisma ./apps/dashboard/prisma
COPY --from=builder --chown=nextjs:nodejs /app/apps/dashboard/src/generated/prisma ./apps/dashboard/src/generated/prisma
# IP range data is read from disk at runtime (cwd=/app => packages/classifier/data)
COPY --from=builder --chown=nextjs:nodejs /app/packages/classifier/data ./packages/classifier/data

USER nextjs

EXPOSE 3000

# Liveness only: a database outage must not mark the container unhealthy
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health/liveness').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/dashboard/server.js"]
