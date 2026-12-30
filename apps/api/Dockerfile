# syntax=docker/dockerfile:1
# Build context: repository root (see docker-compose.yml)

FROM node:24-bookworm-slim AS build
WORKDIR /repo
RUN npm install -g pnpm@10.34.10
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN pnpm install --frozen-lockfile --filter @rag/api...
COPY apps/api/tsconfig.json apps/api/tsconfig.build.json apps/api/
COPY apps/api/src apps/api/src
RUN pnpm --filter @rag/api build

FROM node:24-bookworm-slim AS prod-deps
WORKDIR /repo
RUN npm install -g pnpm@10.34.10
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN pnpm install --frozen-lockfile --prod --filter @rag/api...

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /repo
RUN groupadd --system app && useradd --system --gid app --create-home app
COPY --from=prod-deps /repo/node_modules ./node_modules
COPY --from=prod-deps /repo/apps/api/node_modules ./apps/api/node_modules
COPY --from=build /repo/apps/api/dist ./apps/api/dist
COPY apps/api/drizzle ./apps/api/drizzle
COPY apps/api/package.json ./apps/api/package.json
COPY package.json ./package.json
RUN mkdir -p /data/uploads && chown -R app:app /repo /data/uploads
USER app
EXPOSE 3000
CMD ["node", "apps/api/dist/server.js"]
