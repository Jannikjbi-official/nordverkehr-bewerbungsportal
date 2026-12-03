# Selbsthosting: Web-App und Worker als getrennte, schlanke Images.
# Build:  docker compose build
FROM node:24-alpine AS deps
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci

FROM node:24-alpine AS builder
WORKDIR /app
RUN apk add --no-cache openssl
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN set -a; [ -f build-public.env ] && . ./build-public.env; set +a; npx prisma generate && npx next build \
 && node scripts/slim-docker.mjs web .next/standalone

# Nur Produktions-Abhängigkeiten (für Worker + Setup), ohne Bau- und Testwerkzeuge
FROM node:24-alpine AS prod-deps
WORKDIR /app
RUN apk add --no-cache openssl
COPY package.json package-lock.json trace-excludes.json ./
COPY prisma ./prisma
COPY scripts/slim-docker.mjs ./scripts/
RUN npm ci --omit=dev && npm cache clean --force && node scripts/slim-docker.mjs worker .

# Laufzeit für die Web-App: Node ohne npm/yarn/corepack, in eine Ebene zusammengefasst
FROM node:24-alpine AS web-base
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/yarnpkg /usr/local/bin/corepack \
 && apk add --no-cache openssl && rm -rf /var/cache/apk/* \
 && addgroup -S nodejs && adduser -S nextjs -G nodejs

# ─── Web (Next.js standalone) ───
FROM scratch AS web
COPY --from=web-base / /
WORKDIR /app
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
USER nextjs
EXPOSE 3000
CMD ["node", "server.js"]

# ─── Worker (Discord-Gateway, Outbox, Löschfristen) + Setup-Tasks (Migrationen, Basisdaten) ───
FROM node:24-alpine AS worker
WORKDIR /app
RUN apk add --no-cache openssl
ENV NODE_ENV=production
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY prisma ./prisma
COPY scripts ./scripts
COPY src ./src
COPY worker ./worker
CMD ["npx", "tsx", "--conditions=react-server", "worker/index.ts"]
