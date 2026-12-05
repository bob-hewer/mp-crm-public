# syntax=docker/dockerfile:1
ARG NODE_VERSION=26.14.0
FROM caddy:2.11.9-alpine AS caddy

FROM node:${NODE_VERSION}-bookworm-slim AS toolchain
ENV PNPM_HOME=/pnpm
ENV PATH=/pnpm:$PATH
RUN npm install --global --no-audit --no-fund pnpm@12.26.0
WORKDIR /workspace/app

FROM toolchain AS dependencies
COPY app/package.json app/pnpm-lock.yaml app/pnpm-workspace.yaml app/.npmrc ./
COPY app/patches ./patches
RUN pnpm install --frozen-lockfile

# Local development target. Source/resource directories are bind-mounted by Compose,
# while dependencies remain inside the image.
FROM dependencies AS development
ENV NODE_ENV=development
CMD ["pnpm", "dev"]

FROM dependencies AS source
COPY app/client ./client
COPY app/resources/client ./resources/client
COPY app/eslint.config.mjs app/.prettierrc.json app/.prettierignore ./

FROM source AS checks
RUN pnpm prepare:ui && pnpm architecture:check && pnpm typecheck && pnpm lint && pnpm test && pnpm test:server

FROM checks AS build
RUN pnpm build \
    && test -f client/dist/index.html \
    && test -z "$(find client/dist ! -type d ! -type f -print -quit)"

# Smoke and preview of the standalone static build.
FROM caddy AS runtime
ENV MP_CRM_WEB_API=127.0.0.1:3201
COPY --from=build /workspace/app/client/dist /app/client/dist
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY deploy/licenses/Caddy.txt /usr/local/share/licenses/caddy/LICENSE
EXPOSE 3200
