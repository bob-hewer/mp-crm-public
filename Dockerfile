FROM golang:1.27.5-alpine AS development

ENV GOTOOLCHAIN=local CGO_ENABLED=0 GOMODCACHE=/opt/go-mod GOCACHE=/home/crm/.cache/go-build
RUN apk add --no-cache ca-certificates rclone
RUN addgroup -g 10001 crm && adduser -D -u 10001 -G crm crm \
    && install -d -o crm -g crm -m 0700 /run/mpcrm \
    && mkdir -p /var/lib/mpcrm
WORKDIR /workspace/mp-backend
COPY mp-backend/go.mod mp-backend/go.sum ./
RUN test "$(go env GOVERSION)" = "go$(awk '$1 == "go" {print $2}' go.mod)" \
    && go mod download && go mod verify
COPY mp-backend/ ./
COPY deploy/go-dev/entrypoint.sh deploy/go-dev/probe-proxy.sh /opt/mpcrm/
COPY --chmod=0755 deploy/go-dev/mpcrm /usr/local/bin/mpcrm
COPY Dockerfile /opt/mpcrm/build-recipe
RUN --network=none mpcrm help >/dev/null \
    && find /workspace/mp-backend /opt/mpcrm /usr/local/bin/mpcrm -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1 >/etc/mpcrm-revision
ENTRYPOINT ["/bin/sh", "/opt/mpcrm/entrypoint.sh"]
CMD ["server"]
