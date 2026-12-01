# ── Build ─────────────────────────────────────────────────────────────────────
FROM node:26.14.0-alpine@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f AS builder

RUN apk add --no-cache python3 make g++

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

# ── Runtime ───────────────────────────────────────────────────────────────────
FROM node:26.14.0-alpine@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f AS runner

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
