from dataclasses import dataclass, field
from typing import Protocol
from uuid import UUID


@dataclass(frozen=True, slots=True)
class WebhookDelivery:
    subscription_id: UUID
    webhook_url: str
    secret: str = field(repr=False)
    event: dict[str, object]


class IIntegrationWebhookTransport(Protocol):
    async def send(self, delivery: WebhookDelivery) -> None: ...


class IIntegrationSecretCipher(Protocol):
    def seal(self, token: str) -> bytes: ...
    def open(self, ciphertext: bytes) -> str: ...
