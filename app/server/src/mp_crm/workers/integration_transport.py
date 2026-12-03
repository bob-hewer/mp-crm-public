"""Public HTTPS only; resolved addresses are pinned through TLS and never redirected."""

import asyncio
import hashlib
import hmac
import socket
import time
from ipaddress import ip_address

import httpx

from mp_crm.core.execution.errors import ExecutionValidationError, RetryableJobError
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.integrations.urls import validate_webhook_url
from mp_crm.core.integrations.webhooks import WebhookDelivery
from mp_crm.workers.http_clients import OutboundHttpClients

RETRY_STATUSES = {408, 425, 429}
MAX_RESPONSE_BYTES = 65_536
HTTP_SUCCESS = 200
HTTP_REDIRECT = 300
HTTP_SERVER_ERROR = 500
HTTP_TIMEOUT_SECONDS = 10


async def public_address(host: str, port: int) -> str:
    try:
        addresses = await asyncio.get_running_loop().getaddrinfo(
            host, port, type=socket.SOCK_STREAM
        )
    except OSError:
        raise RetryableJobError from None
    values = tuple(dict.fromkeys(str(item[4][0]) for item in addresses))
    if not values or any(not ip_address(value).is_global for value in values):
        raise ExecutionValidationError
    return values[0]


class IntegrationWebhookTransport:
    def __init__(self, clients: OutboundHttpClients) -> None:
        self._clients = clients

    async def send(self, delivery: WebhookDelivery) -> None:
        try:
            validate_webhook_url(delivery.webhook_url)
        except ValueError:
            raise ExecutionValidationError from None
        url = httpx.URL(delivery.webhook_url)
        body = canonical_json(delivery.event).encode("utf-8")
        timestamp = str(int(time.time()))
        signature = hmac.new(
            delivery.secret.encode("ascii"),
            timestamp.encode("ascii") + b"." + body,
            hashlib.sha256,
        ).hexdigest()
        headers = {
            "Content-Type": "application/json",
            "Host": url.netloc.decode("ascii"),
            "Idempotency-Key": (
                f"{delivery.event['eventId']}:{delivery.subscription_id}"
            ),
            "X-MP-Event-Id": str(delivery.event["eventId"]),
            "X-MP-Timestamp": timestamp,
            "X-MP-Signature": "sha256=" + signature,
        }
        try:
            async with asyncio.timeout(HTTP_TIMEOUT_SECONDS):
                address = await public_address(url.host, url.port or 443)
                async with (
                    self._clients.client(
                        str(url.copy_with(path="/", query=None))
                    ) as client,
                    client.stream(
                        "POST",
                        url.copy_with(host=address),
                        content=body,
                        headers=headers,
                        extensions={"sni_hostname": url.host},
                        timeout=HTTP_TIMEOUT_SECONDS,
                    ) as response,
                ):
                    if (
                        response.status_code in RETRY_STATUSES
                        or response.status_code >= HTTP_SERVER_ERROR
                    ):
                        raise RetryableJobError
                    if not HTTP_SUCCESS <= response.status_code < HTTP_REDIRECT:
                        raise ExecutionValidationError
                    length = 0
                    async for chunk in response.aiter_bytes():
                        length += len(chunk)
                        if length > MAX_RESPONSE_BYTES:
                            raise ExecutionValidationError
        except (httpx.TransportError, TimeoutError):
            raise RetryableJobError from None
