# syntax=docker/dockerfile:1
# Build context: repository root (see docker-compose.yml)

FROM node:24-bookworm-slim AS build
WORKDIR /repo
RUN npm install -g pnpm@10.34.10
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN pnpm install --frozen-lockfile --filter @rag/web...
COPY apps/web apps/web
RUN pnpm --filter @rag/web build

FROM nginx:1.27-alpine AS runtime
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 80
