# ==========================================
# STUDYMATE PRODUCTION SERVER
# Batch 21 - Phase 1
# ==========================================

FROM node:24-bookworm-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./

RUN npm ci --include=dev

COPY tsconfig.json ./
COPY src ./src

RUN npm run build

RUN npm prune --omit=dev


# ==========================================
# PRODUCTION RUNTIME
# ==========================================

FROM node:24-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production
ENV QPDF_PATH=/usr/bin/qpdf

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       qpdf \
       ca-certificates \
    && qpdf --version \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder --chown=node:node \
    /app/package.json ./

COPY --from=builder --chown=node:node \
    /app/node_modules ./node_modules

COPY --from=builder --chown=node:node \
    /app/dist ./dist

# Render Google Drive secret file

RUN ln -s /etc/secrets/.env.drive.json \
    /app/.env.drive.json

USER node

EXPOSE 10000

CMD ["node", "dist/index.js"]