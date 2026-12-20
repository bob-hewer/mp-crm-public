FROM golang:1.27.5-alpine AS go-source

ENV GOTOOLCHAIN=local CGO_ENABLED=0 GOMODCACHE=/opt/go-mod
WORKDIR /workspace/mp-backend
COPY mp-backend/go.mod mp-backend/go.sum ./
RUN test "$(go env GOVERSION)" = "go$(awk '$1 == "go" {print $2}' go.mod)" \
    && go mod download && go mod verify
COPY mp-backend/ ./

FROM go-source AS go-build

ARG REVISION=local
ARG PRODUCT_VERSION
RUN --network=none case "$REVISION" in local) ;; *[!0-9a-f]*|'') exit 1 ;; esac \
    && version="${PRODUCT_VERSION:-preview-$REVISION}" \
    && go build -mod=readonly -buildvcs=false -trimpath \
       -ldflags="-s -w -X mpcrm/internal/cli.buildVersion=$version" -o /out/mpcrm ./cmd \
    && /out/mpcrm version | grep -Fx "mpcrm version $version"

# Standalone backend preview. No frontend or build tools in this image.
FROM alpine:3.25.0 AS go-production

ARG REVISION=local
LABEL org.opencontainers.image.revision=$REVISION
RUN apk add --no-cache ca-certificates rclone tzdata \
    && addgroup -g 10001 crm && adduser -D -u 10001 -G crm crm \
    && install -d -o crm -g crm -m 0700 /run/mpcrm /var/lib/mpcrm
COPY --from=go-build /out/mpcrm /usr/local/bin/mpcrm
ENV XDG_RUNTIME_DIR=/run XDG_STATE_HOME=/var/lib/mpcrm HTTP_ENABLED=true HTTP_HOST=0.0.0.0 HTTP_PORT=3200
USER crm
EXPOSE 3200
HEALTHCHECK --interval=10s --timeout=5s --start-period=90s CMD mpcrm --output ndjson status | grep -Fq '"applicationState":"ready"'
ENTRYPOINT ["/usr/local/bin/mpcrm"]
CMD ["start"]

FROM node:26.14.0-bookworm-slim AS web-build

WORKDIR /workspace/mp-frontend
COPY mp-frontend/package.json mp-frontend/pnpm-lock.yaml mp-frontend/pnpm-workspace.yaml ./
COPY mp-frontend/patches/*.patch patches/
COPY mp-packages/fullcalendar-gantt/package.json ../mp-packages/fullcalendar-gantt/
COPY mp-packages/fullcalendar-gantt/patches/*.patch ../mp-packages/fullcalendar-gantt/patches/
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=cache,target=/root/.local/share/pnpm/store \
    npm install --global "$(node -p 'require("./package.json").packageManager')" \
    && pnpm install --frozen-lockfile
COPY mp-packages/fullcalendar-gantt/src/ ../mp-packages/fullcalendar-gantt/src/
COPY mp-packages/fullcalendar-gantt/styles.css ../mp-packages/fullcalendar-gantt/
COPY mp-frontend/index.html mp-frontend/tsconfig.json mp-frontend/vite.config.ts ./
COPY mp-frontend/src/ src/
COPY mp-frontend/resources/ resources/
COPY mp-frontend/public/ public/
COPY package.json ../package.json
ARG PRODUCT_VERSION
RUN --network=none node -e 'const version = require("../package.json").version; \
    const assert = require("node:assert/strict"); \
    assert.equal(require("./package.json").version, version); \
    if (process.env.PRODUCT_VERSION) assert.equal(process.env.PRODUCT_VERSION, version)' \
    && node node_modules/vite/bin/vite.js build ${PRODUCT_VERSION:+--mode release} && test -s dist/index.html

FROM caddy:2.11.9-alpine AS caddy

# Both services run this image. Only the proxy selects Caddy as its entrypoint.
FROM go-production AS production
COPY --from=caddy /usr/bin/caddy /usr/bin/caddy
COPY deploy/licenses/Caddy.txt /usr/share/licenses/caddy/LICENSE
COPY deploy/go-dev/initialize.sh deploy/go-dev/probe-proxy.sh /opt/mpcrm/
COPY deploy/go-production/Caddyfile /etc/caddy/Caddyfile
COPY deploy/go-production/catalog.json /usr/share/mpcrm/catalog.json
COPY --from=web-build /workspace/mp-frontend/dist/ /usr/share/mpcrm/web/
RUN --network=none MP_CRM_HOST=localhost caddy validate --config /etc/caddy/Caddyfile

# Keep the development image as the default for existing Compose users.
FROM go-source AS development

ENV GOCACHE=/home/crm/.cache/go-build
RUN apk add --no-cache ca-certificates rclone tzdata
RUN addgroup -g 10001 crm && adduser -D -u 10001 -G crm crm \
    && install -d -o crm -g crm -m 0700 /run/mpcrm \
    && mkdir -p /var/lib/mpcrm
COPY deploy/go-dev/entrypoint.sh deploy/go-dev/initialize.sh deploy/go-dev/probe-proxy.sh /opt/mpcrm/
COPY --chmod=0755 deploy/go-dev/mpcrm /usr/local/bin/mpcrm
COPY Dockerfile /opt/mpcrm/build-recipe
RUN --network=none mpcrm help >/dev/null \
    && find /workspace/mp-backend /opt/mpcrm /usr/local/bin/mpcrm -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1 >/etc/mpcrm-revision
ENTRYPOINT ["/bin/sh", "/opt/mpcrm/entrypoint.sh"]
CMD ["server"]
