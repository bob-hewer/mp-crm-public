"""Durable recipient-owned entries for the CRM notification center."""

from dataclasses import dataclass
from datetime import datetime
from typing import Literal, Protocol, cast
from uuid import UUID

NOTIFICATION_LIMIT = 100

type NotificationKind = Literal[
    "task_reminder",
    "task_digest",
    "workflow_request",
    "resource_conflict",
    "record_feed",
]


@dataclass(frozen=True, slots=True)
class UserNotification:
    id: UUID
    kind: NotificationKind
    created_at: datetime
    read: bool
    payload: dict[str, object]


def notification_categories(entry: UserNotification) -> tuple[str, ...]:
    if entry.kind == "record_feed":
        values = entry.payload.get("categories")
        if isinstance(values, list):
            return tuple(
                value
                for value in cast("list[object]", values)
                if isinstance(value, str)
                and value in ("creator", "responsible", "favorites")
            )
        return ("favorites",)
    if entry.kind in ("task_digest", "task_reminder"):
        return ("reminders",)
    return ("system",)


class IUserNotificationRepository(Protocol):
    async def deliver(
        self,
        recipient: UUID,
        kind: NotificationKind,
        key: str,
        payload: dict[str, object],
    ) -> None: ...

    async def favorite(
        self, recipient: UUID, object_id: UUID, record_id: UUID, *, enabled: bool | None
    ) -> bool: ...

    async def mark_all_read(self, recipient: UUID) -> None: ...

    async def unread(
        self, recipient: UUID, offset: int
    ) -> tuple[UserNotification, ...]: ...

    async def recent(
        self, recipient: UUID, offset: int = 0
    ) -> tuple[UserNotification, ...]: ...

    async def acknowledge(
        self,
        recipient: UUID,
        ids: tuple[UUID, ...],
        *,
        dismiss: bool,
    ) -> None: ...
