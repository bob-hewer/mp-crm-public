"""Verify body limits and the ordering of archive authorization."""

from collections.abc import Iterator
from http import HTTPStatus

from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from starlette.exceptions import HTTPException

from mp_crm.api.auth_headers import MAX_AUTH_BODY_BYTES, AuthHeadersMiddleware
from mp_crm.api.backup_upload_guard import BackupUploadGuard


def test_exchange_routes_accept_bodies_above_the_generic_limit() -> None:
    app = FastAPI()
    app.add_middleware(AuthHeadersMiddleware)

    @app.post("/api/{path:path}")
    async def consume(request: Request, path: str) -> int:
        assert path
        return len(await request.body())

    body = b"x" * (MAX_AUTH_BODY_BYTES + 1)
    with TestClient(app) as client:
        for operation in ("import", "update-many", "delete-many"):
            assert client.post(
                f"/api/records/Task/{operation}", content=body
            ).json() == len(body)
        assert (
            client.post("/api/auth/login", content=body).status_code
            == HTTPStatus.REQUEST_ENTITY_TOO_LARGE
        )


def test_backup_authorizes_before_reading_large_body() -> None:
    app = FastAPI()
    reads = 0

    async def authorize(request: Request) -> None:
        assert reads == 0
        if "x-test-admin" not in request.headers:
            raise HTTPException(403)

    app.add_middleware(BackupUploadGuard, authorize=authorize)
    app.add_middleware(AuthHeadersMiddleware)

    @app.post("/api/admin/backup/{operation}")
    async def consume(request: Request, operation: str) -> int:
        assert operation in {"preview", "restore"}
        return len(await request.body())

    def chunks() -> Iterator[bytes]:
        nonlocal reads
        reads += 1
        yield b"x" * (MAX_AUTH_BODY_BYTES + 1)

    with TestClient(app) as client:
        for operation in ("preview", "restore"):
            path = f"/api/admin/backup/{operation}"
            reads = 0
            assert (
                client.post(path, content=chunks()).status_code == HTTPStatus.FORBIDDEN
            )
            assert reads == 0
            response = client.post(
                path, content=chunks(), headers={"x-test-admin": "1"}
            )
            assert response.json() == MAX_AUTH_BODY_BYTES + 1
