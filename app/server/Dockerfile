# syntax=docker/dockerfile:1
ARG PYTHON_VERSION=3.15.2
ARG UV_VERSION=0.13.12

FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv

FROM python:${PYTHON_VERSION}-slim-bookworm AS base
COPY --from=uv /uv /uvx /bin/
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PROJECT_ENVIRONMENT=/opt/venv
WORKDIR /build/server
COPY server/pyproject.toml server/uv.lock server/README.md server/.python-version server/hatch_build.py ./
COPY server/src ./src
COPY resources/server/metadata/system /build/resources/server/metadata/system
COPY resources/client/i18n /build/resources/client/i18n
COPY resources/client/calculations /build/resources/client/calculations

FROM base AS development
COPY server/tests ./tests
COPY server/scripts/export_predicates.py server/scripts/export_backup_feed_fields.sql ./scripts/
COPY client/tests/fixtures /build/client/tests/fixtures
COPY client/src/core/filters/predicate-program.json /build/client/src/core/filters/predicate-program.json
RUN uv sync --locked --no-editable
CMD ["uv", "run", "--locked", "pytest"]

FROM base AS builder
RUN uv sync --locked --no-dev --no-editable

FROM python:${PYTHON_VERSION}-slim-bookworm AS runtime
ENV PATH=/opt/venv/bin:$PATH \
    MP_CRM_BIND_HOST=0.0.0.0 \
    MP_CRM_PORT=3201
COPY --from=builder /opt/venv /opt/venv
WORKDIR /app
EXPOSE 3201
CMD ["mp-crm-server"]
