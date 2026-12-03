"""Bounded HTTP adapter. Explicit origins are an operator-owned egress policy."""

import asyncio

import httpx
from pydantic import JsonValue, TypeAdapter

from mp_crm.core.auth.origin import normalized_origin
from mp_crm.core.config import Settings
from mp_crm.core.execution.errors import ExecutionValidationError, RetryableJobError
from mp_crm.core.workflows.http_models import MAX_HTTP_BYTES, HttpStep
from mp_crm.core.workflows.http_validation import prepare_http_request
from mp_crm.workers.http_clients import OutboundHttpClients

JSON_VALUE: TypeAdapter[JsonValue] = TypeAdapter(JsonValue)


class WorkflowHttpTransport:
    def __init__(self, settings: Settings, clients: OutboundHttpClients) -> None:
        self._origins = frozenset(settings.workflow_http_origins)
        self._tokens = settings.workflow_http_bearer_tokens
        self._clients = clients

    def _request(
        self, step: HttpStep, key: str
    ) -> tuple[httpx.URL, dict[str, str], bytes | None]:
        url, headers, body = prepare_http_request(step, self._origins, key)
        origin = normalized_origin(
            str(url.copy_with(path="/", query=None, fragment=None))
        )
        token = self._tokens.get(origin)
        if token is not None:
            headers["Authorization"] = f"Bearer {token.get_secret_value()}"
        return url, headers, body

    async def send(self, step: HttpStep, key: str) -> dict[str, JsonValue]:
        url, headers, body = self._request(step, key)
        try:
            async with (
                asyncio.timeout(step.timeout_seconds),
                self._clients.client(
                    str(url.copy_with(path="/", query=None))
                ) as client,
                client.stream(
                    step.method,
                    url,
                    headers=headers,
                    content=body,
                    timeout=step.timeout_seconds,
                ) as response,
            ):
                # HTTP statuses are workflow data, including 4xx/5xx. Conditions can
                # branch on status; only uncertain transport failures are retried.
                chunks = bytearray()
                async for chunk in response.aiter_bytes():
                    chunks.extend(chunk)
                    if len(chunks) > MAX_HTTP_BYTES:
                        raise ExecutionValidationError
                text = chunks.decode("utf-8")
                content_type = response.headers.get("content-type", "").split(";")[0]
                result: JsonValue = text
                if content_type == "application/json" or content_type.endswith("+json"):
                    result = JSON_VALUE.validate_json(text)
                return {
                    "status": response.status_code,
                    "body": result,
                    "contentType": content_type,
                }
        except (httpx.TransportError, TimeoutError):
            raise RetryableJobError from None
