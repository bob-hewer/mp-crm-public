"""Bridge existing persistence adapters to the explicit execution transaction scope."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.core.execution.changes import ChangeBuffer
from mp_crm.orm.access.operation_state import invalidate_access_state

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

    from mp_crm.records.models import RecordResult


BUFFER_KEY = "mp_crm_execution_changes"


def buffer_for(executor: AsyncSession | AsyncConnection) -> ChangeBuffer | None:
    value = executor.info.get(BUFFER_KEY)
    return value if isinstance(value, ChangeBuffer) else None


def record_change(
    executor: AsyncSession | AsyncConnection,
    object_id: UUID,
    before: RecordResult | None,
    after: RecordResult,
    *,
    reason: str = "record",
) -> None:
    if after.object_key == "User" and before != after:
        invalidate_access_state(executor)
    buffer = buffer_for(executor)
    if buffer is not None:
        buffer.record(object_id, before, after, reason=reason)


def action_change(
    executor: AsyncSession | AsyncConnection,
    event_type: str,
    object_key: str,
    record_id: UUID | None,
    details: dict[str, object],
) -> None:
    buffer = buffer_for(executor)
    if buffer is not None:
        buffer.action(event_type, object_key, record_id, details)
