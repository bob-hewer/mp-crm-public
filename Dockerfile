FROM golang:1.27.5-alpine AS go-source

ENV GOTOOLCHAIN=local CGO_ENABLED=0 GOMODCACHE=/opt/go-mod
WORKDIR /workspace/mp-backend
COPY mp-backend/go.mod mp-backend/go.sum ./
RUN test "$(go env GOVERSION)" = "go$(awk '$1 == "go" {print $2}' go.mod)" \
    && go mod download && go mod verify
COPY mp-backend/ ./

FROM go-source AS go-build

ARG REVISION=local
RUN --network=none case "$REVISION" in local) ;; *[!0-9a-f]*|'') exit 1 ;; esac \
    && go build -mod=readonly -buildvcs=false -trimpath \
       -ldflags="-s -w -X mpcrm/internal/cli.buildVersion=preview-$REVISION" -o /out/mpcrm ./cmd \
    && /out/mpcrm version | grep -Fx "mpcrm version preview-$REVISION"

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

# Keep the development image as the default for existing Compose users.
FROM go-source AS development

ENV GOCACHE=/home/crm/.cache/go-build
RUN apk add --no-cache ca-certificates rclone tzdata
RUN addgroup -g 10001 crm && adduser -D -u 10001 -G crm crm \
    && install -d -o crm -g crm -m 0700 /run/mpcrm \
    && mkdir -p /var/lib/mpcrm
COPY deploy/go-dev/entrypoint.sh deploy/go-dev/probe-proxy.sh /opt/mpcrm/
COPY --chmod=0755 deploy/go-dev/mpcrm /usr/local/bin/mpcrm
COPY Dockerfile /opt/mpcrm/build-recipe
RUN --network=none mpcrm help >/dev/null \
    && find /workspace/mp-backend /opt/mpcrm /usr/local/bin/mpcrm -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1 >/etc/mpcrm-revision
ENTRYPOINT ["/bin/sh", "/opt/mpcrm/entrypoint.sh"]
CMD ["server"]
