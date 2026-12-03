from __future__ import annotations

import asyncio
import hashlib
import hmac
from dataclasses import replace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx
import pytest

from mp_crm.core.execution.context import (
    ExecutionContext,
    current_context,
    execution_context,
    mutation_context,
)
from mp_crm.core.execution.errors import ExecutionValidationError, RetryableJobError
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.integrations.urls import validate_webhook_url
from mp_crm.core.integrations.webhooks import WebhookDelivery
from mp_crm.workers.http_clients import OutboundHttpClients
from mp_crm.workers.integration_transport import (
    MAX_RESPONSE_BYTES,
    IntegrationWebhookTransport,
    public_address,
)


@pytest.mark.parametrize(
    "url",
    [
        "http://example.test/hook",
        "https://127.0.0.1/hook",
        "https://[::1]/hook",
        "https://10.0.0.1/hook",
        "https://169.254.169.254/hook",
        "https://localhost/hook",
        "https://private.local/hook",
        "https://user:password@example.test/hook",
        "https://example.test/hook#fragment",
        "https://example.test\\@127.0.0.1/hook",
    ],
)
def test_webhook_url_rejects_private_and_ambiguous_endpoints(url: str) -> None:
    with pytest.raises(ValueError, match="public HTTPS"):
        validate_webhook_url(url)


def test_dns_rebinding_is_blocked_for_all_answers() -> None:
    async def scenario() -> None:
        loop = asyncio.get_running_loop()
        with patch.object(
            loop,
            "getaddrinfo",
            AsyncMock(return_value=[(2, 1, 6, "", ("8.8.8.8", 443))]),
        ):
            assert await public_address("example.test", 443) == "8.8.8.8"
        for addresses in [
            [],
            [(2, 1, 6, "", ("127.0.0.1", 443))],
            [(2, 1, 6, "", ("8.8.8.8", 443)), (2, 1, 6, "", ("10.0.0.1", 443))],
        ]:
            with (
                patch.object(loop, "getaddrinfo", AsyncMock(return_value=addresses)),
                pytest.raises(ExecutionValidationError),
            ):
                await public_address("example.test", 443)

    asyncio.run(scenario())


def test_https_transport_signs_raw_body_pins_dns_and_bounds_responses(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests: list[httpx.Request] = []
    opened: list[httpx.AsyncClient] = []
    client_type = httpx.AsyncClient
    status = 204
    content = b""

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(status, content=content)

    def client(**kwargs: object) -> httpx.AsyncClient:
        assert kwargs["trust_env"] is False
        assert kwargs["follow_redirects"] is False
        value = client_type(transport=httpx.MockTransport(respond))
        opened.append(value)
        return value

    async def resolve(_host: str, _port: int) -> str:
        return "8.8.8.8"

    monkeypatch.setattr(httpx, "AsyncClient", client)
    monkeypatch.setattr("mp_crm.workers.integration_transport.public_address", resolve)

    async def scenario() -> None:
        nonlocal status, content
        clients = OutboundHttpClients()
        transport = IntegrationWebhookTransport(clients)
        delivery = WebhookDelivery(
            uuid4(),
            "https://n8n.example.test/hook",
            "secret" * 10,
            {"eventId": str(uuid4()), "objectKey": "Item"},
        )
        await transport.send(delivery)
        request = requests[-1]
        assert request.url.host == "8.8.8.8"
        assert request.headers["host"] == "n8n.example.test"
        assert request.extensions["sni_hostname"] == "n8n.example.test"
        assert request.content == canonical_json(delivery.event).encode()
        expected = hmac.new(
            delivery.secret.encode(),
            request.headers["X-MP-Timestamp"].encode() + b"." + request.content,
            hashlib.sha256,
        ).hexdigest()
        assert hmac.compare_digest(
            request.headers["X-MP-Signature"], "sha256=" + expected
        )
        key = request.headers["Idempotency-Key"]
        await transport.send(delivery)
        assert requests[-1].headers["Idempotency-Key"] == key
        assert len(opened) == 1
        await transport.send(
            replace(delivery, webhook_url="https://other.example.test/hook")
        )
        assert len(opened) == 2  # noqa: PLR2004 - same IP, distinct TLS origins.
        assert requests[-1].extensions["sni_hostname"] == "other.example.test"
        for response_status in (429, 500):
            status = response_status
            with pytest.raises(RetryableJobError):
                await transport.send(delivery)
        for response_status in (401, 307):
            status = response_status
            with pytest.raises(ExecutionValidationError):
                await transport.send(delivery)
        status = 200
        content = b"x" * (MAX_RESPONSE_BYTES + 1)
        with pytest.raises(ExecutionValidationError):
            await transport.send(delivery)
        await clients.close()
        assert all(client.is_closed for client in opened)

    asyncio.run(scenario())


def test_old_execution_context_and_nested_suppression_are_compatible() -> None:
    actor = uuid4()
    value = ExecutionContext(actor, actor, uuid4(), origin="api")
    old = value.payload()
    old.pop("suppressN8n")
    assert ExecutionContext.decode(canonical_json(old)).suppress_n8n is False
    expected_semantics = {
        key: entry
        for key, entry in old.items()
        if key not in {"correlationId", "causationId"}
    }
    assert value.semantic_payload() == expected_semantics
    with execution_context(value):
        with mutation_context(ignore_n8n_trigger=True):
            assert current_context().suppress_n8n is True
            assert current_context().semantic_payload()["suppressN8n"] is True
            assert current_context().suppress_automation is False
            with mutation_context():
                assert current_context().suppress_n8n is True
        with mutation_context(ignore_workflows=True):
            assert current_context().suppress_n8n is True
            assert current_context().suppress_automation is True
        assert current_context() == value
