"""Only explicitly trusted peers may supply the login client's address."""

import asyncio

import pytest
from pydantic import ValidationError
from uvicorn._types import (
    ASGIReceiveCallable,
    ASGIReceiveEvent,
    ASGISendCallable,
    ASGISendEvent,
    Scope,
)
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

from mp_crm.core.config import Settings


@pytest.mark.parametrize(
    ("peer", "expected"), [("10.1.0.2", "198.51.100.3"), ("10.2.0.2", "10.2.0.2")]
)
def test_forwarded_client_requires_trusted_peer(peer: str, expected: str) -> None:
    settings = Settings(trusted_proxies=("10.1.0.0/24",))
    addresses: list[str] = []

    async def app(
        scope: Scope, _receive: ASGIReceiveCallable, _send: ASGISendCallable
    ) -> None:
        assert scope["type"] == "http"
        client = scope["client"]
        assert client is not None
        addresses.append(client[0])

    async def receive() -> ASGIReceiveEvent:
        return {"type": "http.disconnect"}

    async def send(_message: ASGISendEvent) -> None:
        return

    middleware = ProxyHeadersMiddleware(
        app, trusted_hosts=list(settings.trusted_proxies)
    )
    asyncio.run(
        middleware(
            {
                "type": "http",
                "asgi": {"version": "3.0", "spec_version": "2.3"},
                "http_version": "1.1",
                "server": ("localhost", 80),
                "method": "POST",
                "root_path": "",
                "path": "/api/auth/login",
                "raw_path": b"/api/auth/login",
                "query_string": b"",
                "state": {},
                "scheme": "http",
                "client": (peer, 1234),
                "headers": [(b"x-forwarded-for", b"198.51.100.3")],
            },
            receive,
            send,
        )
    )
    assert addresses == [expected]


@pytest.mark.parametrize("proxy", ["*", "proxy.local", "invalid"])
def test_proxy_configuration_rejects_implicit_trust(proxy: str) -> None:
    with pytest.raises(ValidationError):
        Settings(trusted_proxies=(proxy,))
