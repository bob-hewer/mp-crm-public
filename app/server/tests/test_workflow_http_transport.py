import asyncio

import httpx
import pytest

from mp_crm.core.config import Settings
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.workflows.http_models import HttpStep
from mp_crm.workers.http_clients import OutboundHttpClients
from mp_crm.workers.http_transport import WorkflowHttpTransport

UNPROCESSABLE = 422


def test_http_policy_and_bounded_response(monkeypatch: pytest.MonkeyPatch) -> None:
    client_type = httpx.AsyncClient
    requests: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.url.path == "/large":
            return httpx.Response(200, content=b"x" * 100_001)
        return httpx.Response(UNPROCESSABLE, json={"error": "bad input"})

    def client(**kwargs: object) -> httpx.AsyncClient:
        assert kwargs["follow_redirects"] is False
        assert kwargs["trust_env"] is False
        return client_type(transport=httpx.MockTransport(respond))

    monkeypatch.setattr(httpx, "AsyncClient", client)

    async def scenario() -> None:
        clients = OutboundHttpClients()
        transport = WorkflowHttpTransport(
            Settings(workflow_http_origins=("https://example.test",)), clients
        )
        with pytest.raises(ExecutionValidationError):
            await transport.send(HttpStep(url="https://other.test"), "key")
        with pytest.raises(ExecutionValidationError):
            await transport.send(
                HttpStep(
                    url="https://example.test", headers={"Authorization": "secret"}
                ),
                "key",
            )
        result = await transport.send(
            HttpStep(url="https://example.test/hook"), "stable-key"
        )
        assert result["status"] == UNPROCESSABLE
        assert result["body"] == {"error": "bad input"}
        assert len(requests) == 1
        assert requests[0].headers["Idempotency-Key"] == "stable-key"
        with pytest.raises(ExecutionValidationError):
            await transport.send(HttpStep(url="https://example.test/large"), "key")
        await clients.close()

    asyncio.run(scenario())
