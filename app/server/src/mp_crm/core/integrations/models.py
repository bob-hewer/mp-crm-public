from dataclasses import dataclass, field
from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from mp_crm.core.access.record_event_visibility import DeletedVisibility
from mp_crm.core.execution.models import HandlerKey
from mp_crm.core.integrations.urls import validate_webhook_url

WEBHOOK_HANDLER = HandlerKey("integration.webhook", 1)
EVENT_TYPES = (
    "record.create",
    "record.read",
    "record.update",
    "record.delete",
    "record.purge",
    "record.restore",
    "record.calculate",
    "relation.link",
    "relation.unlink",
)
LEGACY_EVENT_TYPES = ("record.archive",)
MAX_SUBSCRIPTIONS_PER_OWNER = 64


class SubscriptionCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)
    object_key: str = Field(alias="objectKey", pattern=r"^[A-Z][A-Za-z0-9]{0,62}$")
    event_types: list[str] = Field(alias="eventTypes", min_length=1, max_length=10)
    webhook_url: str = Field(alias="webhookUrl", max_length=2048)
    secret: str = Field(min_length=32, max_length=256, repr=False)

    @field_validator("event_types")
    @classmethod
    def validate_events(cls, value: list[str]) -> list[str]:
        if len(value) != len(set(value)) or any(
            item not in (*EVENT_TYPES, *LEGACY_EVENT_TYPES) for item in value
        ):
            message = "Unsupported or duplicate event type"
            raise ValueError(message)
        return value

    @field_validator("webhook_url")
    @classmethod
    def validate_url(cls, value: str) -> str:
        return validate_webhook_url(value)

    @field_validator("secret")
    @classmethod
    def validate_secret(cls, value: str) -> str:
        if not value.isascii() or not value.isprintable():
            message = "Webhook secret must contain printable ASCII characters"
            raise ValueError(message)
        return value


@dataclass(frozen=True, slots=True)
class EventSubscription:
    id: UUID
    owner_id: UUID
    object_key: str
    event_types: tuple[str, ...]
    webhook_url: str
    encrypted_secret: bytes = field(repr=False)
    created_at: datetime
    idempotency_key: str | None = None
    request_hash: str | None = field(default=None, repr=False)


class WebhookJob(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    subscription_id: UUID = Field(alias="subscriptionId")
    event: dict[str, object]
    deleted_records: dict[str, list[str]] = Field(
        default_factory=dict, alias="deletedRecords"
    )
    deleted_visibility: list[DeletedVisibility] = Field(
        default_factory=list[DeletedVisibility], alias="deletedVisibility"
    )
