# syntax=docker/dockerfile:1
FROM caddy:2.11.9-alpine AS caddy

FROM node:26.14.0-bookworm-slim AS client-dependencies
ENV PNPM_HOME=/pnpm
ENV PATH=/pnpm:$PATH
RUN npm install --global --no-audit --no-fund pnpm@12.26.0
WORKDIR /workspace/app
COPY app/package.json app/pnpm-lock.yaml app/pnpm-workspace.yaml app/.npmrc ./
COPY app/patches ./patches
RUN pnpm install --frozen-lockfile

FROM client-dependencies AS client-build
ARG MP_CRM_RELEASE_BUILD=0
COPY app/client ./client
COPY app/resources/client ./resources/client
RUN pnpm build \
    && test -f client/dist/index.html \
    && test -z "$(find client/dist ! -type d ! -type f -print -quit)"

FROM ghcr.io/astral-sh/uv:0.13.12 AS uv
FROM python:3.15.2-slim-bookworm AS server-build
COPY --from=uv /uv /bin/uv
ENV UV_PROJECT_ENVIRONMENT=/opt/venv UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1
WORKDIR /build/server
COPY app/server/pyproject.toml app/server/uv.lock app/server/README.md app/server/.python-version app/server/hatch_build.py ./
COPY app/server/src ./src
COPY app/resources/server/metadata/system /build/resources/server/metadata/system
COPY app/resources/client/i18n /build/resources/client/i18n
COPY app/resources/client/calculations /build/resources/client/calculations
RUN uv sync --locked --no-dev --no-editable

FROM python:3.15.2-slim-bookworm AS runtime
ENV PATH=/opt/venv/bin:$PATH MP_CRM_BIND_HOST=0.0.0.0 MP_CRM_PORT=3201 PYTHONUNBUFFERED=1
RUN groupadd --gid 1000 crm && useradd --uid 1000 --gid crm --create-home crm \
    && install -d -o crm -g crm /data/configuration /data/files /data/restore-key /data/caddy
COPY --from=server-build /opt/venv /opt/venv
COPY --from=caddy /usr/bin/caddy /usr/bin/caddy
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --chmod=0555 deploy/prepare-install.py /opt/mp-crm/prepare-install
COPY deploy/licenses/Caddy.txt /usr/local/share/licenses/caddy/LICENSE
WORKDIR /app
COPY --from=client-build /workspace/app/client/dist ./client/dist
USER crm
EXPOSE 3080 3200 3201 3443
CMD ["mp-crm-server"]

FROM runtime AS development
ENV NODE_ENV=development PYTHONPATH=/workspace/app/server/src
COPY --from=client-dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=client-dependencies /usr/local/LICENSE /usr/local/share/licenses/node/LICENSE
COPY --from=client-dependencies /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=client-dependencies --chown=crm:crm /workspace/app /workspace/app
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o crm -g crm /pnpm \
    && entry="/usr/local/lib/node_modules/pnpm/$(node -p 'require("/usr/local/lib/node_modules/pnpm/package.json").bin.pnpm')" \
    && test -f "$entry" \
    && chmod a+x "$entry" \
    && ln -s "$entry" /usr/local/bin/pnpm
COPY --chown=crm:crm app/client /workspace/app/client
COPY --chown=crm:crm app/resources /workspace/app/resources
COPY --chown=crm:crm app/server/src /workspace/app/server/src
WORKDIR /workspace/app
USER crm
RUN node --version && pnpm --version && pnpm exec vite --version
CMD ["mp-crm-server"]

FROM runtime AS production
