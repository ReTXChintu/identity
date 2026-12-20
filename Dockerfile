# pass-port as an image. GitHub builds it (.github/workflows/image.yml), never
# the server. Nothing secret goes in: settings are given when it starts, and the
# backups it makes live in /data, outside it.
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY admin/package.json admin/package-lock.json ./admin/
RUN npm --prefix admin ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY admin ./admin
RUN npx tsc -p tsconfig.json && npm --prefix admin run build

FROM node:24-bookworm-slim AS packages
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --omit=dev

FROM node:24-bookworm-slim
# pg_dump from PostgreSQL's own packages: it must not be older than the server it
# dumps (18), and Debian's is.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
  && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/keyrings/pgdg.asc \
  && echo "deb [signed-by=/usr/share/keyrings/pgdg.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update && apt-get install -y --no-install-recommends postgresql-client-18 \
  && apt-get purge -y --auto-remove curl && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production BACKUP_DIR=/data/backups
WORKDIR /app
COPY --from=packages /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/admin/dist ./admin/dist
COPY package.json ./
CMD ["node", "dist/index.js"]
