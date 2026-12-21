# syntax=docker/dockerfile:1

# =============================================================================
# Stage 0: Shared Base Runtime Image
# =============================================================================
FROM node:20-alpine AS base
WORKDIR /app

# =============================================================================
# Stage 1A: Isolated Production Dependencies (No devDependencies in history)
# =============================================================================
FROM base AS prod-deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# =============================================================================
# Stage 1B: TypeScript Builder (devDependencies stay trapped in this stage)
# =============================================================================
FROM base AS builder
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build:prod

# =============================================================================
# Stage 2: Lean Non-Root Production Runtime Image
# =============================================================================
FROM base AS production

ARG APP_VERSION=1.0.0
ENV NODE_ENV=production
ENV PORT=3000
ENV APP_VERSION=${APP_VERSION}

COPY --chown=node:node package.json ./
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist

USER node
EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health/ready').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/src/index.js"]
