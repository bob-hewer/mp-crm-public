FROM golang:1.27.5-alpine AS go
FROM redis:8.12.0-alpine AS redis
FROM postgres:18.7-alpine AS development

COPY --from=go /usr/local/go /usr/local/go
COPY --from=redis /usr/local/bin/redis-server /usr/local/bin/redis-cli /usr/local/bin/
ENV PATH="/usr/local/go/bin:/usr/local/bin:${PATH}" \
    GOTOOLCHAIN=local CGO_ENABLED=0 GOMODCACHE=/opt/go-mod GOCACHE=/home/crm/.cache/go-build
RUN addgroup -S redis && adduser -S -G redis redis \
    && addgroup -g 10001 crm && adduser -D -u 10001 -G crm crm \
    && mkdir -p /run/mpcrm /var/lib/mpcrm /var/lib/redis \
    && chown crm:crm /run/mpcrm && chmod 0700 /run/mpcrm \
    && redis-server --version && redis-cli --version

WORKDIR /workspace/mp-backend
COPY mp-backend/go.mod mp-backend/go.sum ./
RUN test "$(go env GOVERSION)" = "go$(awk '$1 == "go" {print $2}' go.mod)" \
    && go mod download && go mod verify
COPY mp-backend/ ./
COPY deploy/go-dev/ /opt/mpcrm/
COPY Dockerfile /opt/mpcrm/build-recipe
RUN --network=none install -m 0755 /opt/mpcrm/mpcrm /usr/local/bin/mpcrm \
    && install -m 0644 /opt/mpcrm/10-crm-owner.sql /docker-entrypoint-initdb.d/10-crm-owner.sql \
    && gosu crm go build -mod=readonly -o /tmp/mpcrm-warm ./cmd && rm /tmp/mpcrm-warm \
    && find /workspace/mp-backend /opt/mpcrm -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1 >/etc/mpcrm-revision
ENTRYPOINT ["/bin/bash", "/opt/mpcrm/entrypoint.sh"]
CMD ["backend"]
