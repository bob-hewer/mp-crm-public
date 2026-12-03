"""Private publication transport never grants authority or exposes backend failures."""

import asyncio
from http import HTTPStatus

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError
from starlette.status import WS_1008_POLICY_VIOLATION
from starlette.websockets import WebSocketDisconnect

from mp_crm.api.publication_proxy import PublicationProxy, PublisherOnly
from mp_crm.bootstrap.publisher_cli import create_publisher_app
from mp_crm.core.config import Settings
from mp_crm.orm.database_roles import ApplicationRoles, DatabaseRoleError


@pytest.mark.parametrize(
    "url",
    [
        "http://u:password@publisher",
        "http://publisher:bad",
        "http://publisher:0",
        "http://publisher/path",
        "http://publisher?secret=1",
        "file:///publisher",
    ],
)
def test_publisher_origin_configuration_rejects_credentials_paths_and_invalid_ports(
    url: str,
) -> None:
    with pytest.raises(ValidationError):
        Settings.model_validate({"publisher_url": url})


@pytest.mark.parametrize(
    ("runtime", "publisher"),
    [
        ("same", "same"),
        ("pg_read_all_data", "publisher"),
        ("runtime", "public"),
        ("runtime;DROP ROLE owner", "publisher"),
    ],
)
def test_application_roles_reject_reserved_shared_and_unquoted_names(
    runtime: str, publisher: str
) -> None:
    with pytest.raises(DatabaseRoleError):
        ApplicationRoles(runtime, publisher)


@pytest.mark.parametrize("failure", ["server", "disconnect", "redirect"])
@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", "/api/admin/configuration/publish"),
        ("POST", "/api/pipelines/Deal/activate"),
        ("PUT", "/api/pipelines/Deal"),
    ],
)
def test_proxy_preserves_browser_authority_and_hides_backend_failure(
    failure: str,
    method: str,
    path: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests: list[httpx.Request] = []

    def backend(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if failure == "disconnect":
            message = "private_owner_password_and_database_dsn"
            raise httpx.ConnectError(message, request=request)
        return httpx.Response(
            HTTPStatus.INTERNAL_SERVER_ERROR
            if failure == "server"
            else HTTPStatus.TEMPORARY_REDIRECT,
            text="private_owner_password_and_database_dsn",
            headers={"Location": "http://private_owner_password_and_database_dsn"},
        )

    def client(**kwargs: object) -> httpx.AsyncClient:
        del kwargs
        return httpx.AsyncClient(
            transport=httpx.MockTransport(backend), trust_env=False
        )

    monkeypatch.setattr("mp_crm.api.publication_proxy.AsyncClient", client)
    app = PublicationProxy(FastAPI(), publisher_url="http://publisher")

    async def execute() -> None:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://api"
        ) as public:
            response = await public.request(
                method,
                path,
                content=b'{"bundle":{}}',
                headers={
                    "Authorization": "Bearer original-token",
                    "Cookie": "session=original-cookie",
                    "Origin": "https://crm.example",
                    "X-CSRF-Token": "original-csrf",
                    "Sec-Fetch-Site": "cross-site",
                    "X-Actor-ID": "forged-admin",
                    "Content-Type": "application/json",
                    "Idempotency-Key": "original-retry-key",
                },
            )
            assert response.status_code == HTTPStatus.SERVICE_UNAVAILABLE
            assert "private_owner" not in response.text
            assert "location" not in response.headers
            assert len(requests) == 1
            assert requests[0].method == method
            assert requests[0].url.path == path
            assert requests[0].content == b'{"bundle":{}}'
            assert requests[0].headers["authorization"] == "Bearer original-token"
            assert requests[0].headers["cookie"] == "session=original-cookie"
            assert requests[0].headers["origin"] == "https://crm.example"
            assert requests[0].headers["x-csrf-token"] == "original-csrf"
            assert requests[0].headers["sec-fetch-site"] == "cross-site"
            assert requests[0].headers["idempotency-key"] == "original-retry-key"
            assert "x-actor-id" not in requests[0].headers

    asyncio.run(execute())


def test_private_publisher_denies_general_api_and_websockets() -> None:
    with TestClient(PublisherOnly(FastAPI())) as client:
        assert (
            client.post("/api/auth/login", json={}).status_code == HTTPStatus.NOT_FOUND
        )
        with (
            pytest.raises(WebSocketDisconnect) as caught,
            client.websocket_connect("/api/live"),
        ):
            pytest.fail("Publisher must not accept runtime WebSockets")
        assert caught.value.code == WS_1008_POLICY_VIOLATION


def test_publisher_cannot_recursively_proxy_publication() -> None:
    with pytest.raises(ValueError, match="must not proxy"):
        create_publisher_app(
            Settings.model_validate({"publisher_url": "http://publisher"})
        )
