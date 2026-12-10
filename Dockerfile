# ── Build ─────────────────────────────────────────────────────────────────────
FROM node:26.15.0-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS builder

RUN apk add --no-cache python3 make g++

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

# ── Runtime ───────────────────────────────────────────────────────────────────
FROM node:26.15.0-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS runner

RUN apk add --no-cache sqlite

WORKDIR /app

ENV NODE_ENV=production
ENV HOME=/data
ENV PORT=3000

# Standalone output
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public

# Schema needed at runtime (loaded from process.cwd()/src/db/schema.sql)
COPY --from=builder /app/src/db/schema.sql ./src/db/schema.sql

VOLUME ["/data"]
EXPOSE 3000

CMD ["node", "server.js"]
